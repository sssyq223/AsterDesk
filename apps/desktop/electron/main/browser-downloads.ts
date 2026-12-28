import { randomUUID } from "node:crypto";
import type { DownloadItem, WebContents } from "electron";
import { browserError } from "./browser-automation";
import type { BrowserCdp } from "./browser-cdp";
import { isAllowedHttpUrl } from "./safe-open-external";

type State = "pending" | "cancelling" | "progressing" | "completed" | "cancelled" | "interrupted" | "not-started";
type Report = {
  downloadId: string; state: State; filename?: string; path?: string;
  receivedBytes?: number; totalBytes?: number;
};

function parse(input: Record<string, unknown>) {
  const { operation = "start", uid, downloadId, timeoutMs = 5000 } = input;
  if (input.path !== undefined || input.url !== undefined || input.savePath !== undefined) {
    throw browserError("INVALID_ARGUMENT", "Downloads require a page link and the native save dialog");
  }
  if (operation === "start") {
    if (typeof uid !== "string" || !uid.trim() || downloadId !== undefined) {
      throw browserError("INVALID_ARGUMENT", "Start requires a current link uid");
    }
    return { operation, uid } as const;
  }
  if ((operation !== "wait" && operation !== "status" && operation !== "cancel") ||
      typeof downloadId !== "string" || !downloadId || uid !== undefined ||
      typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 15000) {
    throw browserError("INVALID_ARGUMENT", "Expected a downloadId and status, cancel or wait (0-15000 ms)");
  }
  return { operation, downloadId, timeoutMs } as const;
}

function normalized(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (!isAllowedHttpUrl(raw) && !(url.protocol === "blob:" && isAllowedHttpUrl(url.origin))) return;
    url.hash = "";
    return url.href;
  } catch { return undefined; }
}

async function linkTarget(wc: WebContents, backendNodeId: number) {
  const resolved = await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId });
  const objectId = resolved.object?.objectId;
  if (!objectId) throw browserError("NOT_FOUND", "Download link is no longer available");
  try {
    const response = await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId, returnByValue: true,
      functionDeclaration: "function(){return this.closest('a[href]')?.href}",
    });
    const href = response.result?.value;
    const target = typeof href === "string" && normalized(href);
    if (!target) throw browserError("INVALID_ARGUMENT", "Select a direct HTTP(S) or web blob download link");
    return target;
  } finally {
    if (!wc.isDestroyed() && wc.debugger.isAttached()) await wc.debugger.sendCommand("Runtime.releaseObject", { objectId });
  }
}

/** Observe a single click without changing Electron's save prompt or claiming unrelated downloads. */
class Transfer {
  readonly report: Report = { downloadId: randomUUID(), state: "pending" };
  private readonly session: Electron.Session;
  private item?: DownloadItem;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly waiters = new Set<() => void>();
  readonly owner: string;
  private readonly wc: WebContents;
  private target: string;

  constructor(owner: string, wc: WebContents, target: string) {
    this.owner = owner;
    this.wc = wc;
    this.target = target;
    this.session = wc.session;
  }

  get active() {
    return ["pending", "progressing", "cancelling"].includes(this.report.state);
  }

  listen() {
    this.session.on("will-download", this.receive);
    this.timer = setTimeout(() => this.finish("not-started"), 15000);
  }

  private readonly receive = (_event: Electron.Event, item: DownloadItem, source: WebContents) => {
    if (source !== this.wc || !this.timer) return;
    const [initial] = item.getURLChain();
    if (!initial || normalized(initial) !== this.target) return;
    this.stopListening();
    this.item = item;
    this.report.filename = item.getFilename();
    item.once("done", this.done);
    if (this.report.state === "cancelling") item.cancel();
    else this.report.state = "progressing";
  };

  private stopListening() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.session.off("will-download", this.receive);
    this.target = "";
  }

  private readonly done = (_event: Electron.Event, state: "completed" | "cancelled" | "interrupted") => {
    if (state === "completed") this.report.path = this.item?.getSavePath();
    this.finish(state);
  };

  private finish(state: State) {
    this.stopListening();
    this.snapshot();
    this.report.state = state;
    this.item?.off("done", this.done);
    this.item = undefined;
    for (const resolve of this.waiters) resolve();
  }

  snapshot() {
    if (this.item) {
      this.report.receivedBytes = this.item.getReceivedBytes();
      this.report.totalBytes = this.item.getTotalBytes();
    }
    return { ...this.report };
  }

  cancel() {
    if (!this.active || this.report.state === "cancelling") return;
    // The click may still be in flight. Keep matching until Chromium supplies the item.
    this.report.state = "cancelling";
    this.item?.cancel();
  }

  dispose() {
    if (this.active) this.finish("interrupted");
  }

  async wait(timeoutMs: number, signal?: AbortSignal) {
    if (!this.active || timeoutMs === 0) return;
    signal?.throwIfAborted();
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        signal?.removeEventListener("abort", finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.waiters.add(finish);
      signal?.addEventListener("abort", finish, { once: true });
    });
  }
}

/** Only the latest transfer is retained per live guest. Closing it releases observation, not a user-approved save. */
export class BrowserDownloads {
  private readonly transfers = new Map<number, Transfer>();

  forget(id: number) {
    this.transfers.get(id)?.dispose();
    this.transfers.delete(id);
  }

  clear(owner?: string) {
    for (const [id, transfer] of this.transfers) {
      if (!owner || owner === transfer.owner) this.forget(id);
    }
  }

  async run(wc: WebContents, owner: string, cdp: BrowserCdp, input: Record<string, unknown>,
    check: () => void, signal?: AbortSignal) {
    const args = parse(input);
    check();
    if (args.operation !== "start") {
      const transfer = this.transfers.get(wc.id);
      if (!transfer || transfer.owner !== owner || transfer.report.downloadId !== args.downloadId) {
        throw browserError("NOT_FOUND", "No matching download on this tab");
      }
      if (args.operation === "cancel") transfer.cancel();
      if (args.operation === "wait") await transfer.wait(args.timeoutMs, signal);
      check();
      return transfer.snapshot();
    }
    const node = cdp.requireUid(args.uid);
    const target = await linkTarget(wc, node);
    check();
    if (this.transfers.get(wc.id)?.active) throw browserError("BUSY", "A download is already pending on this tab");
    const transfer = new Transfer(owner, wc, target);
    this.transfers.set(wc.id, transfer);
    try {
      await cdp.click(wc, args.uid, () => {
        check();
        if (this.transfers.get(wc.id) !== transfer || cdp.requireUid(args.uid) !== node) {
          throw browserError("UNAVAILABLE", "Download target changed before dispatch");
        }
        transfer.listen();
      });
      check();
      return transfer.snapshot();
    } catch (error) {
      if (this.transfers.get(wc.id) === transfer) this.forget(wc.id);
      throw error;
    }
  }
}
