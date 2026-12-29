import type { WebContents } from "electron";
import { acquireBrowserCdp } from "./browser-cdp-connection";

type Lease = ReturnType<typeof acquireBrowserCdp>;
type Loader = { id: string; request?: string; url?: string; committed: boolean; invalidBefore: boolean; downloadConfirmed?: boolean };

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? value as Record<string, unknown> : {};
}

/** One passive observer per guest. Only a full sequence on one lease can repair a failed page. */
export class BrowserNavigationTracker {
  private readonly session: WebContents["session"];
  private lease?: Lease;
  private mainFrame?: string;
  private loader?: Loader;
  private lastStarted?: string;
  private buffered: Array<[string, Record<string, unknown>]> = [];
  private aborted?: Loader;
  private disposed = false;
  private invalid = false;

  constructor(private readonly wc: WebContents, private readonly recovered: () => void, private readonly started: (loaderId: string) => void = () => {}) {
    this.session = wc.session;
    wc.once("destroyed", this.dispose);
    wc.on("did-start-loading", this.connect);
    this.session.on("will-download", this.download);
    this.connect();
  }

  get blocked(): boolean {
    return this.invalid || !!this.loader;
  }

  /** An explicit app request has its own loadURL promise and failure handling. */
  beginRequest(): void {
    this.buffered = [];
    this.loader = undefined;
    this.aborted = undefined;
    this.invalid = false;
    this.connect();
  }

  invalidate(): void {
    this.buffered = [];
    this.aborted = undefined;
    this.loader = undefined;
    this.invalid = true;
  }

  readonly dispose = (): void => {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.wc.isDestroyed()) {
      this.wc.removeListener("destroyed", this.dispose);
      this.wc.removeListener("did-start-loading", this.connect);
    }
    this.session.removeListener("will-download", this.download);
    this.release();
  };

  private release(): void {
    const lease = this.lease;
    this.lease = undefined;
    this.mainFrame = undefined;
    this.buffered = [];
    this.aborted = undefined;
    if (this.loader) this.invalidate();
    lease?.release();
  }

  private readonly download = (_event: unknown, item: { getURLChain(): string[] }, contents: WebContents): void => {
    if (contents !== this.wc) return;
    const urls = item.getURLChain();
    if (!this.mainFrame) {
      this.buffered.push(["downloadConfirmed", { urls }]);
      return;
    }
    this.confirmDownload(urls);
  };

  private confirmDownload(urls: string[]): void {
    const candidate = this.aborted ?? this.loader;
    if (!candidate || candidate.committed || !candidate.url || !urls.includes(candidate.url)) return;
    if (candidate !== this.aborted) {
      candidate.downloadConfirmed = true;
      return;
    }
    this.invalid = candidate.invalidBefore;
    this.aborted = undefined;
  }

  private readonly connect = (): void => {
    if (this.disposed || this.wc.isDestroyed() || this.lease?.isCurrent()) return;
    this.release();
    try {
      const lease: Lease = acquireBrowserCdp(this.wc, (method, params) => {
        if (this.lease === lease && lease.isCurrent()) this.observe(method, fields(params));
      }, () => {
        if (this.lease !== lease) return;
        this.release();
        queueMicrotask(this.connect);
      });
      this.lease = lease;
      // Never wait for a renderer to start before issuing its first loadURL.
      void this.enable(lease).catch(() => {
        if (this.lease !== lease) return;
        this.release();
        console.warn("Browser navigation observer initialization failed; retrying on next load");
      });
    } catch {
      console.warn("Browser navigation observer unavailable; retrying on next load");
    }
  };

  private async enable(lease: Lease): Promise<void> {
    await Promise.all([
      lease.send("Page.enable"), lease.send("Network.enable"),
      lease.send("Page.setLifecycleEventsEnabled", { enabled: true }),
    ]);
    const tree = await lease.send("Page.getFrameTree");
    if (this.lease !== lease || !lease.isCurrent()) return;
    const frame = fields(fields(fields(tree).frameTree).frame);
    if (typeof frame.id !== "string" || !frame.id) throw new Error("Missing main frame");
    this.mainFrame = frame.id;
    const buffered = this.buffered;
    this.buffered = [];
    for (const [method, params] of buffered) {
      this.observe(method, params);
      // Page.enable may miss a commit already in progress. The frame-tree
      // response proves that commit, but only for the observed start's loader.
      if (method === "Page.frameStartedNavigating" && this.loader?.id === frame.loaderId) {
        this.observe("Page.frameNavigated", { frame });
      }
    }
  }

  private observe(method: string, p: Record<string, unknown>): void {
    const main = this.mainFrame;
    if (method === "downloadConfirmed") {
      if (Array.isArray(p.urls)) this.confirmDownload(p.urls.filter((url): url is string => typeof url === "string"));
      return;
    }
    if (!main) {
      if (method === "Page.frameStartedNavigating" || method === "Page.frameNavigated" ||
          method === "Page.lifecycleEvent" || method === "Network.loadingFailed" ||
          method === "Network.requestWillBeSent" && p.type === "Document") this.buffered.push([method, p]);
      return;
    }
    if (method === "Page.frameStartedNavigating" && p.frameId === main &&
        p.navigationType !== "sameDocument" && p.navigationType !== "historySameDocument" &&
        typeof p.loaderId === "string" && p.loaderId && p.loaderId !== this.lastStarted) {
      this.lastStarted = p.loaderId;
      this.aborted = undefined;
      this.loader = { id: p.loaderId, committed: false, invalidBefore: this.invalid };
      this.started(p.loaderId);
      return;
    }
    const loader = this.loader;
    if (!loader) return;
    if (method === "Network.requestWillBeSent" && p.type === "Document" && p.frameId === main &&
        p.loaderId === loader.id && typeof p.requestId === "string") {
      loader.request = p.requestId;
      const url = fields(p.request).url;
      if (typeof url === "string") loader.url = url;
    } else if (method === "Network.loadingFailed" && loader.request && p.requestId === loader.request) {
      const aborted = p.errorText === "net::ERR_ABORTED" ? loader : undefined;
      this.invalidate();
      this.aborted = aborted;
      if (aborted?.downloadConfirmed && aborted.url) this.confirmDownload([aborted.url]);
    } else if (method === "Page.frameNavigated") {
      const frame = fields(p.frame);
      if (frame.id !== main || frame.parentId || frame.loaderId !== loader.id) return;
      if (frame.unreachableUrl || typeof frame.url !== "string" || !/^(https?|file):/i.test(frame.url)) {
        this.invalidate();
      } else {
        loader.committed = true;
      }
    } else if (method === "Page.lifecycleEvent" && p.name === "load" && loader.committed &&
        p.frameId === main && p.loaderId === loader.id) {
      this.loader = undefined;
      this.invalid = false;
      this.recovered();
    }
  }
}
