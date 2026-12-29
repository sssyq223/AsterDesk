import type { WebContents } from "electron";
import { BrowserAutomationController, parseBrowserAutomation, browserError } from "./browser-automation";
import { currentAgentCursor, onAgentCursorChanged } from "./agent-accent";
import { AGENT_CURSOR, AGENT_CURSOR_PATH } from "./agent-cursor";
import { travelBrowserPointer } from "./browser-pointer-travel";
import { acquireBrowserCdp, type BrowserCdpLease } from "./browser-cdp-connection";
export { BROWSER_CDP_PROTOCOL } from "./browser-cdp-connection";

/**
 * Deny-by-default CDP methods the public `pi.browser.cdp` API may send.
 * Cookie, storage, target, and network-interception methods stay off this list.
 */
export const BROWSER_CDP_ALLOWLIST = new Set([
  "Page.enable",
  "Page.reload",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.bringToFront",
  "DOM.enable",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.getBoxModel",
  "DOM.describeNode",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.getOuterHTML",
  "DOM.getAttributes",
  "Runtime.enable",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.getProperties",
  "Runtime.awaitPromise",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Accessibility.enable",
  "Accessibility.getFullAXTree",
  "Accessibility.getPartialAXTree",
  "Console.enable",
]);

// A replacement controller may acquire this same guest while its predecessor retires.
const viewportCleanups = new WeakMap<WebContents, Promise<void>>();
const MAX_EVALUATE_CHARS = 64 * 1024;
const MAX_CONSOLE_MESSAGES = 100;
const SCREENSHOT_MAX_WIDTH = 1280;

export type BrowserConsoleMessage = {
  type: string;
  text: string;
  timestamp: number;
};

export type AxNode = {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  backendDOMNodeId?: number;
  childIds?: string[];
};

export type SnapshotResult = {
  tree: string;
  url: string;
  title: string;
  /** Human-readable `role "name"` per uid, so a later click can say what it hit. */
  labels: Map<string, string>;
  capabilities: Awaited<ReturnType<BrowserCdp["capabilities"]>>;
};

export function isAllowedCdpMethod(method: string): boolean {
  return BROWSER_CDP_ALLOWLIST.has(method.trim());
}

/**
 * Flatten an accessibility tree into indented text with stable `eN` uids.
 * Ignored nodes are skipped; uids map to backend DOM node ids for click/fill.
 */
export function flattenAxTree(nodes: AxNode[], uidPrefix = "e"): {
  tree: string;
  uids: Map<string, number>;
  labels: Map<string, string>;
} {
  const byId = new Map<string, AxNode>();
  for (const node of nodes) {
    if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
  }
  const childIds = new Set<string>();
  for (const node of nodes) {
    for (const id of node.childIds ?? []) childIds.add(id);
  }
  const roots = nodes.filter(
    (node) => typeof node.nodeId === "string" && !childIds.has(node.nodeId),
  );
  const uids = new Map<string, number>();
  const labels = new Map<string, string>();
  const lines: string[] = [];
  let next = 1;

  const walk = (node: AxNode, depth: number) => {
    if (!node.ignored) {
      const role = node.role?.value?.trim() || "Generic";
      const name = node.name?.value?.trim() ?? "";
      const uid = `${uidPrefix}${next}`;
      next += 1;
      if (typeof node.backendDOMNodeId === "number") {
        uids.set(uid, node.backendDOMNodeId);
      }
      const label = name ? `${role} ${JSON.stringify(name)}` : role;
      // Keep the element's own words next to its uid: a click can then be
      // described as `button "刷新"` instead of the opaque `uid=e12`.
      labels.set(uid, label);
      lines.push(`${"  ".repeat(depth)}- ${uid} ${label}`);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) walk(child, node.ignored ? depth : depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return { tree: lines.join("\n") || "(empty)", uids, labels };
}

function consoleText(args: unknown): string {
  if (!Array.isArray(args)) return String(args ?? "");
  return args
    .map((arg) => {
      if (!arg || typeof arg !== "object") return String(arg);
      const record = arg as { value?: unknown; description?: string; type?: string };
      if (typeof record.value === "string") return record.value;
      if (record.value !== undefined) return String(record.value);
      if (typeof record.description === "string") return record.description;
      return record.type ?? "";
    })
    .filter(Boolean)
    .join(" ");
}

/**
 * CDP session bound to one guest WebContents. Re-attaches when the view is
 * recreated. Snapshot uids are valid only until the next snapshot.
 */
export class BrowserCdp {
  private readonly automationController = new BrowserAutomationController();
  private detachCleanup: Promise<void> | undefined;
  private activeGuest: WebContents | null = null;
  private unsubscribeCursor: (() => void) | undefined;

  setAgentActive(wc: WebContents, active: boolean): void {
    if (active) {
      if (wc.isDestroyed() || this.activeGuest === wc) return;
      if (this.activeGuest) this.setAgentActive(this.activeGuest, false);
      this.activeGuest = wc;
      this.unsubscribeCursor = onAgentCursorChanged(() => { void this.installPointer(wc); });
      this.activityChanged?.(wc, true);
      if (this.isAttached(wc)) void this.installPointer(wc);
    } else if (this.activeGuest === wc) {
      this.unsubscribeCursor?.();
      this.unsubscribeCursor = undefined;
      this.activeGuest = null;
      this.activityChanged?.(wc, false);
      if (!wc.isDestroyed()) void this.removePointer(wc);
    }
  }

  /** Never infer the host's keyboard target from guest focus alone. */
  private async hostInputState(wc: WebContents): Promise<"focused" | "background" | "blocked"> {
    const host = wc.hostWebContents;
    if (!host) return "focused"; // Standalone or native surface; still subject to pane admission.
    if (host.isDestroyed()) return "blocked";
    try {
      const state: unknown = await host.executeJavaScript(`(() => {
        for (const guest of document.querySelectorAll("webview")) {
          // Other webviews may not have attached yet.
          try { if (guest.getWebContentsId() !== ${wc.id}) continue; } catch { continue; }
          if (guest.dataset.inputBlocked === "true") {
            return guest.dataset.backgroundGuest === "true" ? "background" : "blocked";
          }
          return document.activeElement === guest ? "focused" : "background";
        }
        return "blocked";
      })()`);
      if (host.isDestroyed() || wc.isDestroyed() || wc.hostWebContents !== host) return "blocked";
      return state === "focused" || state === "background" ? state : "blocked";
    } catch (cause) {
      throw Object.assign(browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser host focus could not be verified"), { cause });
    }
  }

  async capabilities(wc: WebContents) {
    const state = await this.hostInputState(wc);
    const available = state !== "blocked" && !wc.isDestroyed() && this.isAttached(wc);
    const foreground = available && state === "focused" && wc.isFocused() && (!this.canFocusInput || this.canFocusInput());
    const native = available && !foreground && Boolean(this.canBackgroundInput?.());
    const syntheticClick = available && !foreground && !native && Boolean(this.canBackgroundDomClick?.());
    const syntheticPointer = available && !foreground && !native && Boolean(wc.hostWebContents && this.canBackgroundDomGesture?.());
    return { inputMode: foreground ? "foreground" : native ? "native-background" : syntheticClick || syntheticPointer ? "synthetic-background" : "unavailable",
      pointer: foreground || native, keyboard: foreground || native, syntheticClick, syntheticPointer } as const;
  }

  private navigation = 0;
  private mouseBusy = false;

  async automation(wc: WebContents, input: unknown, guard?: () => void): Promise<unknown> {
    guard?.();
    const navigation = this.navigation;
    const args = parseBrowserAutomation(input);
    const lease = await this.connect(wc);
    return this.automationController.run(wc, args, {
      beforePress: () => {
        guard?.();
        if (navigation !== this.navigation) throw browserError("UNAVAILABLE", "Browser navigated during key sequence");
      },
      attached: target => this.lease === lease && this.isAttached(target), command: lease.send, capabilities: target => this.capabilities(target),
      send: (target, method, params) => this.dispatch(target, lease, method, params),
      hover: (target, uid) => this.hover(target, uid),
      mouse: (target, gesture, check) => this.mouse(target, gesture, () => {
        guard?.();
        check();
        if (navigation !== this.navigation) throw browserError("UNAVAILABLE", "Browser navigated during gesture");
      }),
    });
  }
  private static readonly POINTER_TRANSITION = "left .18s cubic-bezier(.34,1.4,.64,1),top .18s cubic-bezier(.34,1.4,.64,1)";

  /** Keyframes shared by the presence cursor, injected once per document. */
  private static readonly POINTER_STYLE = [
    "@keyframes __asterdesk_ai_click_ripple{0%{transform:scale(.4);opacity:.85}70%{transform:scale(1.6);opacity:.35}100%{transform:scale(2.2);opacity:0}}",
    "@keyframes __asterdesk_ai_cursor_press{0%{transform:scale(1)}45%{transform:scale(.82)}100%{transform:scale(1)}}",
    "@keyframes __asterdesk_ai_cursor_in{0%{transform:scale(.7);opacity:0}100%{transform:scale(1);opacity:1}}",
  ].join("");

  private attachedGuest: WebContents | null = null;
  private lease?: BrowserCdpLease;
  private pending?: { token: symbol; wc: WebContents; ready: Promise<BrowserCdpLease> };
  /** Re-installs the presence cursor after the guest commits a navigation. */
  private onGuestNavigate?: () => void;

  private snapshotRequest = 0;
  private static snapshotSequence = 0;
  constructor(
    private readonly activityChanged?: (wc: WebContents, active: boolean) => void,
    private readonly canFocusInput?: () => boolean,
    private readonly canBackgroundInput?: () => boolean,
    private readonly canBackgroundDomClick?: () => boolean,
    private readonly canBackgroundDomGesture?: () => boolean,
  ) {}
  private focusEmulated = false;
  private uids = new Map<string, number>();
  /** `role "name"` per uid from the last snapshot, used to narrate actions. */
  private labels = new Map<string, string>();
  private messages: BrowserConsoleMessage[] = [];

  isAttached(wc: WebContents): boolean {
    return this.attachedGuest === wc && Boolean(this.lease?.isCurrent());
  }

  async attach(wc: WebContents): Promise<void> {
    await this.connect(wc);
  }

  private connect(wc: WebContents): Promise<BrowserCdpLease> {
    if (this.pending?.wc === wc && (!this.lease || this.isAttached(wc))) return this.pending.ready;
    const cleanup = this.detach() ?? viewportCleanups.get(wc);
    const token = Symbol();
    const ready = this.open(wc, cleanup, token).catch(error => {
      if (this.pending?.token === token) {
        this.detach();
        this.setAgentActive(wc, false);
      }
      throw error;
    });
    this.pending = { wc, ready, token };
    return ready;
  }

  private async open(wc: WebContents, cleanup: void | Promise<void>, token: symbol): Promise<BrowserCdpLease> {
    while (cleanup) {
      await cleanup;
      cleanup = viewportCleanups.get(wc);
      if (this.pending?.token !== token) throw browserError("UNAVAILABLE", "Browser attachment cancelled");
    }
    if (wc.isDestroyed()) throw browserError("UNAVAILABLE", "Browser target closed while attaching");
    const lease = acquireBrowserCdp(wc, (method, params) => {
      if (this.lease !== lease) return;
      if (method !== "Runtime.consoleAPICalled" && method !== "Console.messageAdded") {
        return;
      }
      const record = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
      const type =
        typeof record.type === "string"
          ? record.type
          : typeof (record.message as { level?: string } | undefined)?.level === "string"
            ? (record.message as { level: string }).level
            : "log";
      const text =
        method === "Console.messageAdded"
          ? String((record.message as { text?: string } | undefined)?.text ?? "")
          : consoleText(record.args);
      this.messages.push({ type, text, timestamp: Date.now() });
      if (this.messages.length > MAX_CONSOLE_MESSAGES) this.messages.shift();
    }, () => {
      if (this.lease === lease) this.detach();
    });
    this.attachedGuest = wc;
    this.lease = lease;
    if (this.activeGuest === wc) void this.installPointer(wc);
    this.onGuestNavigate = () => {
      if (this.lease !== lease) return;
      this.navigation++;
      this.uids.clear();
      this.labels.clear();
      if (this.attachedGuest === wc && this.activeGuest === wc) void this.installPointer(wc);
    };
    wc.on("did-navigate", this.onGuestNavigate);
    wc.on("did-navigate-in-page", this.onGuestNavigate);
    await lease.initializeAutomation();
    if (this.lease !== lease) throw browserError("UNAVAILABLE", "Browser attachment cancelled");
    return lease;
  }

  detach(target?: WebContents): void | Promise<void> {
    const wc = this.attachedGuest;
    const lease = this.lease;
    if (target && target !== (wc ?? this.pending?.wc)) return;
    this.pending = undefined;
    if (!wc || !lease) return this.detachCleanup;
    this.setAgentActive(wc, false);
    const clearViewport = this.automationController.hasViewport();
    this.automationController.reset();
    this.attachedGuest = null;
    this.lease = undefined;
    if (this.onGuestNavigate) {
      wc.removeListener("did-navigate", this.onGuestNavigate);
      wc.removeListener("did-navigate-in-page", this.onGuestNavigate);
    }
    this.onGuestNavigate = undefined;
    this.uids.clear();
    this.labels.clear();
    this.messages = [];
    this.focusEmulated = false;
    if (clearViewport && lease.isCurrent()) {
      // Retire the automation lease immediately, keeping only cleanup alive.
      const cleanupLease = acquireBrowserCdp(wc, () => {}, () => {});
      lease.release();
      const cleanup = this.automationController.clearViewport(cleanupLease.send)
        .catch(error => { if (cleanupLease.isCurrent()) console.warn("[browser] viewport cleanup failed", String(error)); })
        .finally(() => {
          cleanupLease.release();
          if (viewportCleanups.get(wc) === cleanup) viewportCleanups.delete(wc);
          if (this.detachCleanup === cleanup) this.detachCleanup = undefined;
        });
      viewportCleanups.set(wc, cleanup);
      this.detachCleanup = cleanup;
      return cleanup;
    }
    lease.release();
  }

  private currentLease(wc: WebContents): BrowserCdpLease {
    if (this.attachedGuest !== wc || !this.lease?.isCurrent()) throw browserError("UNAVAILABLE", "Browser debugger disconnected");
    return this.lease;
  }

  private inputMode(wc: WebContents): "foreground" | "native-background" {
    if (!wc.isDestroyed() && this.isAttached(wc)) {
      if (wc.isFocused() && (!this.canFocusInput || this.canFocusInput())) return "foreground";
      if (this.canBackgroundInput?.()) return "native-background";
    }
    throw Object.assign(new Error("Browser input target is unavailable or unsupported; background webview may support synthetic mouse, click and fill, not raw hover or keyboard. Query capabilities; do not retry raw Input or bringToFront."), { code: "BROWSER_INPUT_FOCUS_FAILED" });
  }

  private async inputCommand(lease: BrowserCdpLease, method: string, params: Record<string, unknown>) {
    try {
      return await lease.send(method, params);
    } catch (cause) {
      if (this.lease === lease && lease.isCurrent()) throw cause;
      throw Object.assign(browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser input target was disconnected"), { cause });
    }
  }

  private async prepareInput(wc: WebContents): Promise<"foreground" | "native-background"> {
    const lease = this.currentLease(wc);
    const mode = this.inputMode(wc);
    if (mode === "native-background") {
      // Target-local protocol focus: never transfer OS/native focus from the user.
      await this.inputCommand(lease, "Emulation.setFocusEmulationEnabled", { enabled: true });
      this.focusEmulated = true;
    } else {
      if (this.focusEmulated) {
        await this.inputCommand(lease, "Emulation.setFocusEmulationEnabled", { enabled: false });
        this.focusEmulated = false;
      }
      this.assertInputFocus(wc);
      if (await this.hostInputState(wc) !== "focused") {
        throw browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser guest does not own host focus");
      }
      this.assertInputFocus(wc);
    }
    if (this.inputMode(wc) !== mode) {
      throw Object.assign(new Error("Browser input target changed during preparation"), { code: "BROWSER_INPUT_FOCUS_FAILED" });
    }
    return mode;
  }
  private assertInputFocus(wc: WebContents): void {
    // Visibility is not consent to move keyboard focus. A user may be typing
    // in the composer beside this page, in another session, or another app.
    // Foreground input is allowed only while the guest already owns focus.
    if (wc.isDestroyed() || !this.isAttached(wc) || !wc.isFocused() ||
        wc.hostWebContents?.isDestroyed() || (this.canFocusInput && !this.canFocusInput())) {
      throw Object.assign(new Error("Browser input target does not own foreground focus"), {
        code: "BROWSER_INPUT_FOCUS_FAILED",
      });
    }
  }

  private assertInputMode(wc: WebContents, mode: "foreground" | "native-background"): void {
    if (this.inputMode(wc) !== mode) throw new Error("Browser input target changed before dispatch");
  }

  async send(wc: WebContents, method: string, params?: unknown, beforeDispatch?: () => void): Promise<unknown> {
    if (!isAllowedCdpMethod(method)) {
      throw Object.assign(new Error(`CDP method not allowed: ${method}`), {
        code: "PERMISSION_DENIED",
      });
    }
    const lease = await this.connect(wc);
    return this.dispatch(wc, lease, method, params, beforeDispatch);
  }

  private async dispatch(wc: WebContents, lease: BrowserCdpLease, method: string, params?: unknown, beforeDispatch?: () => void) {
    if (this.lease !== lease) throw browserError("UNAVAILABLE", "Browser attachment changed");
    if (method.startsWith("Input.")) this.assertInputMode(wc, await this.prepareInput(wc));
    // Bringing a background page forward is not an input capability.
    if (method === "Page.bringToFront") {
      if (await this.hostInputState(wc) !== "focused") {
        throw browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser guest does not own host focus");
      }
      this.assertInputFocus(wc);
    }
    beforeDispatch?.();
    return lease.send(
      method,
      (params && typeof params === "object" ? params : {}) as Record<string, unknown>,
    );
  }

  async snapshot(wc: WebContents): Promise<SnapshotResult> {
    const request = ++this.snapshotRequest;
    const attachment = await this.connect(wc);
    // Initial navigation may commit while enabling domains, before we read any AX data.
    const navigation = this.navigation;
    const check = () => {
      if (!this.isAttached(wc) || attachment !== this.lease || navigation !== this.navigation || request !== this.snapshotRequest) {
        throw browserError("UNAVAILABLE", "Browser snapshot was superseded or the document changed");
      }
    };
    check();
    const raw = (await attachment.send("Accessibility.getFullAXTree")) as {
      nodes?: AxNode[];
    };
    check();
    const capabilities = await this.capabilities(wc);
    check();
    const flattened = flattenAxTree(Array.isArray(raw?.nodes) ? raw.nodes : [], `e${++BrowserCdp.snapshotSequence}_`);
    this.uids = flattened.uids;
    this.labels = flattened.labels;
    return {
      tree: flattened.tree,
      url: wc.getURL(),
      title: wc.getTitle(),
      labels: flattened.labels,
      capabilities,
    };
  }

  async screenshot(
    wc: WebContents,
    input: { fullPage?: boolean } = {},
  ): Promise<{ mimeType: string; data: string }> {
    const lease = await this.connect(wc);
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (input.fullPage) {
      const metrics = (await lease.send("Page.getLayoutMetrics")) as {
        contentSize?: { width?: number; height?: number };
        cssContentSize?: { width?: number; height?: number };
      };
      const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 0, height: 0 };
      const width = Math.max(1, Number(size.width) || 1);
      const height = Math.max(1, Number(size.height) || 1);
      const scale = width > SCREENSHOT_MAX_WIDTH ? SCREENSHOT_MAX_WIDTH / width : 1;
      clip = { x: 0, y: 0, width, height, scale };
    }
    const result = (await lease.send("Page.captureScreenshot", {
      format: "jpeg",
      quality: 70,
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    })) as { data?: string };
    if (typeof result?.data !== "string" || !result.data) {
      throw new Error("screenshot produced no data");
    }
    return { mimeType: "image/jpeg", data: result.data };
  }

  private async backgroundDomClick(wc: WebContents, uid: string, backendNodeId: number, beforeDispatch?: () => void) {
    const lease = this.currentLease(wc);
    const label = this.labels.get(uid) ?? "";
    const check = () => {
      if (!this.isAttached(wc) || !this.canBackgroundDomClick?.()) {
        throw Object.assign(new Error("Background DOM click target is no longer available"), { code: "BROWSER_INPUT_FOCUS_FAILED" });
      }
    };
    check();
    const resolved = await this.inputCommand(lease, "DOM.resolveNode", { backendNodeId }) as { object?: { objectId?: string } };
    const objectId = resolved.object?.objectId;
    try {
      check();
      if (!objectId) throw new Error("Background DOM click could not resolve the snapshot element");
      beforeDispatch?.();
      const result = await this.inputCommand(lease, "Runtime.callFunctionOn", {
        objectId, returnByValue: true,
        functionDeclaration: `function () {
          if (!this.isConnected || typeof this.click !== "function") throw new Error("Unsupported background DOM click element");
          if (this.matches(':disabled') || this.closest('[inert], [aria-disabled="true"]')) throw new Error("Element is disabled or inert");
          if (!this.getClientRects().length || getComputedStyle(this).visibility === 'hidden') throw new Error("Element is not visible");
          const rect = this.getBoundingClientRect();
          const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
          this.click();
          return point;
        }`,
      }) as { result?: { value?: { x?: number; y?: number } }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      check();
      if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Background DOM activation failed");
      const point = result.result?.value;
      if (typeof point?.x !== "number" || typeof point.y !== "number" || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
        throw new Error("Background DOM activation returned no target point");
      }
      await this.movePointer(wc, point.x, point.y);
      return { x: Math.round(point.x), y: Math.round(point.y), label };
    } finally {
      // Release only this target's temporary reference, even after ownership loss.
      if (objectId && this.isAttached(wc)) {
        try { await lease.send("Runtime.releaseObject", { objectId }); }
        catch { /* Navigation may already have released this remote object. */ }
      }
    }
  }
  async click(
    wc: WebContents,
    uid: string,
    beforeDispatch?: () => void,
  ): Promise<{ x: number; y: number; label: string }> {
    const lease = await this.connect(wc);
    const navigation = this.navigation;
    const backendNodeId = this.requireUid(uid);
    const check = () => {
      if (this.lease !== lease || !this.isAttached(wc) || this.navigation !== navigation) {
        throw browserError("UNAVAILABLE", "Browser click document changed; take a new snapshot");
      }
    };
    const beforePress = () => {
      beforeDispatch?.();
      check();
    };
    if (this.canBackgroundDomClick?.()) return this.backgroundDomClick(wc, uid, backendNodeId, beforePress);
    // Background native input uses target-local emulation, never foregrounding.
    await this.prepareInput(wc);
    check();
    await lease.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    check();
    await this.assertActionable(wc, backendNodeId, check);
    check();
    const model = (await lease.send("DOM.getBoxModel", { backendNodeId })) as {
      model?: { content?: number[] };
    };
    check();
    const quad = model.model?.content;
    if (!Array.isArray(quad) || quad.length < 8) {
      throw Object.assign(new Error(`no box model for ${uid}`), { code: "NOT_FOUND" });
    }
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    await this.dispatch(wc, lease, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
      pointerType: "mouse",
    }, beforePress);
    check();
    await this.dispatch(wc, lease, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
      pointerType: "mouse",
    }, check);
    check();
    // Leave a pointer at the exact CDP target. Native WebContentsView input has
    // no renderer cursor overlay of its own, so without this the user sees a
    // page react but never learns where the agent clicked.
    const label = this.labels.get(uid) ?? "";
    await this.movePointer(wc, x, y);
    check();
    return { x: Math.round(x), y: Math.round(y), label };
  }

  private async assertActionable(wc: WebContents, backendNodeId: number, check?: () => void): Promise<void> {
    const lease = this.currentLease(wc);
    const node = await lease.send("DOM.resolveNode", { backendNodeId }) as { object?: { objectId?: string } };
    const objectId = node.object?.objectId;
    try {
      check?.();
      if (!objectId) throw browserError("NOT_FOUND", "Element no longer exists; take a new snapshot");
      const result = await lease.send("Runtime.callFunctionOn", { objectId, returnByValue: true,
        functionDeclaration: `function () {
          if (!this.isConnected || !this.getClientRects().length || getComputedStyle(this).visibility === 'hidden') throw new Error('Element is not visible');
          if (this.matches(':disabled') || this.closest('[inert], [aria-disabled="true"]')) throw new Error('Element is disabled or inert');
          const r = this.getBoundingClientRect();
          const hit = this.ownerDocument.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          if (hit !== this && !this.contains(hit)) throw new Error('Element is covered by another element');
        }`,
      }) as { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      check?.();
      if (result.exceptionDetails) throw browserError("NOT_ACTIONABLE", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Element is not actionable");
    } finally { if (objectId && this.lease === lease && lease.isCurrent()) await lease.send("Runtime.releaseObject", { objectId }); }
  }

  private async mouse(
    wc: WebContents,
    input: Extract<ReturnType<typeof parseBrowserAutomation>, { action: "mouse" }>,
    check: () => void,
  ): Promise<unknown> {
    check();
    if (this.mouseBusy) throw browserError("UNAVAILABLE", "A mouse gesture is already active");
    this.mouseBusy = true;
    const lease = this.currentLease(wc);
    const navigation = this.navigation;
    let pressed = false;
    let mode: "foreground" | "native-background" | "synthetic-background" | undefined;
    let { x, y } = input;
    try {
      const metrics = await lease.send("Page.getLayoutMetrics") as {
        cssVisualViewport?: { clientWidth: number; clientHeight: number };
      };
      check();
      const viewport = metrics.cssVisualViewport;
      const inside = (px: number, py: number) => viewport && px < viewport.clientWidth && py < viewport.clientHeight;
      if (!inside(x, y) || (input.gesture === "drag" && !inside(input.toX, input.toY))) {
        throw browserError("INVALID_ARGUMENT", "Mouse coordinates outside the current viewport");
      }
      const capabilities = await this.capabilities(wc);
      check();
      if (capabilities.inputMode === "unavailable" || (!capabilities.pointer && !capabilities.syntheticPointer)) {
        throw browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser mouse target is unavailable or blocked");
      }
      // Pin one route for the entire gesture. A later focus failure must never replay input.
      mode = capabilities.inputMode;
      const synthetic = mode === "synthetic-background";
      const available = () => {
        check();
        if (synthetic && (!this.isAttached(wc) || !this.canBackgroundDomGesture?.())) {
          throw browserError("BROWSER_INPUT_FOCUS_FAILED", "Background DOM mouse target is no longer available");
        }
      };
      const dispatch = async (type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel", buttons: number, extra: Record<string, number> = {}) => {
        available();
        if (synthetic) {
          if (await this.hostInputState(wc) === "blocked") {
            throw browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser mouse target became blocked");
          }
          available();
          if (type === "mousePressed") pressed = true;
          await this.syntheticMouseEvent(wc, type, x, y, buttons, extra);
          if (type === "mouseReleased") pressed = false;
          available();
          return;
        }
        const current = await this.prepareInput(wc);
        check();
        this.assertInputMode(wc, current);
        if (current !== mode) throw browserError("BROWSER_INPUT_FOCUS_FAILED", "Browser mouse input mode changed");
        const edge = type === "mousePressed" || type === "mouseReleased";
        if (type === "mousePressed") pressed = true;
        await lease.send("Input.dispatchMouseEvent", {
          type, x, y, buttons, button: edge || buttons ? "left" : "none", pointerType: "mouse",
          ...(edge ? { clickCount: 1 } : {}), ...extra,
        });
        if (type === "mouseReleased") pressed = false;
      };
      const target = { x, y };
      // Read this document's marker rather than retaining coordinates across navigation.
      const position = this.activeGuest === wc ? await lease.send("Runtime.evaluate", {
        expression: `(() => {
          const cursor = document.getElementById("__asterdesk_ai_pointer");
          if (!cursor) return null;
          return { x: parseFloat(cursor.style.left), y: parseFloat(cursor.style.top) };
        })()`, returnByValue: true,
      }) as { result?: { value?: { x: number; y: number } } } : undefined;
      available();
      const origin = position?.result?.value;
      const from = origin && Number.isFinite(origin.x) && Number.isFinite(origin.y)
        && origin.x >= 0 && origin.y >= 0 && inside(origin.x, origin.y) ? origin : undefined;
      await travelBrowserPointer(from, target, available, async point => {
        x = point.x;
        y = point.y;
        await dispatch("mouseMoved", 0);
        available();
        await this.movePointer(wc, x, y, "move");
      });
      if (input.gesture === "click") await this.movePointer(wc, x, y, "press");
      available();
      if (input.gesture === "scroll") {
        await dispatch("mouseWheel", 0, { deltaX: input.deltaX, deltaY: input.deltaY });
      } else if (input.gesture === "click" || input.gesture === "drag") {
        await dispatch("mousePressed", 1);
        if (input.gesture === "drag") {
          for (let i = 1; i <= input.steps; i++) {
            // Pace held moves at approximately one frame; do not animate ahead of the input.
            await new Promise(resolve => setTimeout(resolve, 16));
            x = input.x + (input.toX - input.x) * i / input.steps;
            y = input.y + (input.toY - input.y) * i / input.steps;
            await dispatch("mouseMoved", 1);
            available();
            await this.movePointer(wc, x, y, "move");
          }
        }
        await dispatch("mouseReleased", 0, synthetic && input.gesture === "click" ? { click: 1 } : {});
      }
      // Give Chromium one nominal frame to paint before a short activity removes the marker.
      if (this.activeGuest === wc && input.gesture !== "drag") await new Promise(resolve => setTimeout(resolve, 16));
      return { gesture: input.gesture, x, y, dispatched: true, mode, trusted: !synthetic };
    } finally {
      try {
        // Release off the page on interruption, never reattach or target another document.
        if (pressed && lease === this.lease && navigation === this.navigation && this.isAttached(wc)) {
          if (mode === "synthetic-background") {
            if (this.canBackgroundDomGesture?.()) await this.syntheticMouseEvent(wc, "mouseReleased", -1, -1, 0);
          } else {
            await lease.send("Input.dispatchMouseEvent", {
              type: "mouseReleased", x: -1, y: -1, button: "left", buttons: 0, clickCount: 0, pointerType: "mouse",
            });
          }
        }
      } finally {
        this.mouseBusy = false;
      }
    }
  }

  /**
   * Target-local pointer feedback for a background DOM guest. These are
   * synthetic DOM events, not trusted Input: no focus, no host keyboard target.
   */
  private async syntheticMouseEvent(
    wc: WebContents,
    type: "mouseMoved" | "mousePressed" | "mouseReleased" | "mouseWheel",
    x: number,
    y: number,
    buttons: number,
    extra: Record<string, number> = {},
  ): Promise<void> {
    const lease = this.currentLease(wc);
    const payload = JSON.stringify({
      type, x, y, buttons,
      deltaX: extra.deltaX ?? 0, deltaY: extra.deltaY ?? 0, click: extra.click === 1,
    });
    const expression = `(() => {
      const p = ${payload};
      const key = Symbol.for("asterdesk.browser.syntheticPointer");
      const state = window[key] ??= {};
      const target = document.elementFromPoint(p.x, p.y) || document.documentElement;
      const base = {
        bubbles: true, cancelable: true, composed: true, view: window,
        clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y,
        button: 0, buttons: p.buttons, detail: 1,
      };
      const pointer = (kind, bubbles = true) => {
        if (typeof PointerEvent === "function") {
          target.dispatchEvent(new PointerEvent(kind, { ...base, bubbles, pointerId: 1, pointerType: "mouse", isPrimary: true }));
        }
      };
      const mouse = (kind, extra = {}) => target.dispatchEvent(new MouseEvent(kind, { ...base, ...extra }));
      if (p.type === "mouseMoved" || p.type === "mousePressed") {
        const previous = state.hover?.deref();
        if (previous !== target) {
          if (previous && previous.isConnected) {
            previous.dispatchEvent(new PointerEvent("pointerout", { ...base, bubbles: true, relatedTarget: target, pointerId: 1, pointerType: "mouse", isPrimary: true }));
            previous.dispatchEvent(new MouseEvent("mouseout", { ...base, bubbles: true, relatedTarget: target }));
            previous.dispatchEvent(new PointerEvent("pointerleave", { ...base, bubbles: false, relatedTarget: target, pointerId: 1, pointerType: "mouse", isPrimary: true }));
            previous.dispatchEvent(new MouseEvent("mouseleave", { ...base, bubbles: false, relatedTarget: target }));
          }
          target.dispatchEvent(new PointerEvent("pointerover", { ...base, bubbles: true, relatedTarget: previous || null, pointerId: 1, pointerType: "mouse", isPrimary: true }));
          target.dispatchEvent(new MouseEvent("mouseover", { ...base, bubbles: true, relatedTarget: previous || null }));
          target.dispatchEvent(new PointerEvent("pointerenter", { ...base, bubbles: false, relatedTarget: previous || null, pointerId: 1, pointerType: "mouse", isPrimary: true }));
          target.dispatchEvent(new MouseEvent("mouseenter", { ...base, bubbles: false, relatedTarget: previous || null }));
          state.hover = new WeakRef(target);
        }
      }
      if (p.type === "mouseMoved") {
        pointer("pointermove"); mouse("mousemove");
      } else if (p.type === "mousePressed") {
        state.down = new WeakRef(target);
        pointer("pointerdown"); mouse("mousedown");
      } else if (p.type === "mouseReleased") {
        const down = state.down?.deref();
        delete state.down;
        pointer("pointerup"); mouse("mouseup");
        if (p.click && down === target && target.isConnected && !target.matches(":disabled") && !target.closest("[inert], [aria-disabled='true']")) {
          mouse("click");
        }
      } else if (p.type === "mouseWheel") {
        const wheelBase = { ...base, deltaX: p.deltaX, deltaY: p.deltaY, deltaMode: 0 };
        const event = new WheelEvent("wheel", wheelBase);
        if (!target.dispatchEvent(event)) return true;
        let node = target;
        while (node && node !== document.documentElement && node !== document.body) {
          const style = getComputedStyle(node);
          const scrollY = /(auto|scroll|overlay)/.test(style.overflowY) && node.scrollHeight > node.clientHeight;
          const scrollX = /(auto|scroll|overlay)/.test(style.overflowX) && node.scrollWidth > node.clientWidth;
          if (scrollY || scrollX) {
            const before = [node.scrollLeft, node.scrollTop];
            node.scrollBy({ left: p.deltaX, top: p.deltaY, behavior: "instant" });
            if (node.scrollLeft !== before[0] || node.scrollTop !== before[1]) return true;
          }
          node = node.parentElement;
        }
        window.scrollBy({ left: p.deltaX, top: p.deltaY, behavior: "instant" });
      }
      return true;
    })()`;
    const result = await lease.send("Runtime.evaluate", { expression, returnByValue: true }) as {
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result?.exceptionDetails) {
      throw browserError("TOOL_FAILED", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Synthetic mouse event failed");
    }
  }

  private async hover(wc: WebContents, uid: string): Promise<unknown> {
    const lease = this.currentLease(wc);
    const backendNodeId = this.requireUid(uid);
    await this.prepareInput(wc);
    await lease.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    await this.assertActionable(wc, backendNodeId);
    const result = await lease.send("DOM.getBoxModel", { backendNodeId }) as { model?: { content?: number[] } };
    const q = result.model?.content;
    if (!q || q.length < 8) throw browserError("NOT_FOUND", "Element has no pointer target");
    const x = (q[0] + q[2] + q[4] + q[6]) / 4, y = (q[1] + q[3] + q[5] + q[7]) / 4;
    await this.dispatch(wc, lease, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0, pointerType: "mouse" });
    return { x, y, label: this.labels.get(uid) ?? "", dispatched: true };
  }

  /**
   * In-page script factory that guarantees the presence cursor exists.
   *
   * Declared as a snippet because it is re-run before every move and after
   * every navigation: a committed navigation wipes injected DOM, and a page
   * that rewrites `document.body` would otherwise drop the cursor.
   */
  private pointerBootstrap(): string {
    const palette = currentAgentCursor();
    const { canvas, size, hotspot, strokeWidth } = AGENT_CURSOR;
    return `const ensurePointer = () => {
      const id = "__asterdesk_ai_pointer";
      const styleId = "__asterdesk_ai_pointer_style";
      if (!document.getElementById(styleId)) {
        const style = document.createElement("style");
        style.id = styleId;
        style.textContent = ${JSON.stringify(BrowserCdp.POINTER_STYLE)};
        document.documentElement.append(style);
      }
      const host = document.body || document.documentElement;
      let cursor = document.getElementById(id);
      if (!cursor) {
        cursor = document.createElement("span");
        cursor.id = id;
        cursor.setAttribute("aria-hidden", "true");
        // Parked off-screen so it does not flash at 0,0 before the first move.
        cursor.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;"
          + "left:-9999px;top:-9999px;width:${size}px;height:${size}px;transform-origin:0 0;"
          + "transition:${BrowserCdp.POINTER_TRANSITION};";
        // A real cursor silhouette, so the user reads it as a mouse rather than
        // a highlight ring: an arrow body plus a click ripple at its tip.
        const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        arrow.setAttribute("viewBox", "0 0 ${canvas} ${canvas}");
        arrow.setAttribute("width", "${size}");
        arrow.setAttribute("height", "${size}");
        arrow.innerHTML = '<path d="${AGENT_CURSOR_PATH}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>';
        // Keep the artwork's hotspot, not the SVG's bounding corner, at the input point.
        arrow.style.cssText = "display:block;overflow:visible;transform:translate(${-hotspot[0] * size / canvas}px,${-hotspot[1] * size / canvas}px)";
        cursor.append(arrow);
        host.append(cursor);
      }
      cursor.querySelector("path").setAttribute("fill", ${JSON.stringify(palette.fill)});
      cursor.querySelector("path").setAttribute("stroke", ${JSON.stringify(palette.stroke)});
      document.getElementById("__asterdesk_ai_pointer_ripple")?.style.setProperty("border-color", ${JSON.stringify(palette.fill)});
      return cursor;
    };`;
  }

  /**
   * Installs the presence cursor. Idempotent, and safe to call on a page that
   * has not committed a document yet.
   */
  private async installPointer(wc: WebContents): Promise<void> {
    if (wc.isDestroyed() || this.activeGuest !== wc) return;
    try {
      await this.currentLease(wc).send("Runtime.evaluate", {
        expression: `(() => { ${this.pointerBootstrap()} ensurePointer(); })()`,
        returnByValue: true,
      });
    } catch {
      // No document yet (about:blank mid-navigation). did-navigate calls back in.
    }
  }

  /** Drops the cursor once the debugger lets go of the guest. */
  private async removePointer(wc: WebContents): Promise<void> {
    try {
      await this.currentLease(wc).send("Runtime.evaluate", {
        expression: `(() => {
          delete window[Symbol.for("asterdesk.browser.syntheticPointer")];
          document.getElementById("__asterdesk_ai_pointer")?.remove();
          document.getElementById("__asterdesk_ai_pointer_ripple")?.remove();
        })()`,
        returnByValue: true,
      });
    } catch {
      // Guest is gone; there is nothing left to clean up.
    }
  }

  /**
   * Moves the presence cursor onto the element being driven, then pulses it.
   *
   * The cursor lives only during active browser work. Reusing the debugger
   * between operations must not leave a control marker on an idle page.
   */
  private async movePointer(
    wc: WebContents,
    x: number,
    y: number,
    feedback: "element" | "move" | "press" = "element",
  ): Promise<void> {
    if (this.activeGuest !== wc) return;
    const left = Math.max(0, Math.round(Number(x) || 0));
    const top = Math.max(0, Math.round(Number(y) || 0));
    const expression = `(() => {
      ${this.pointerBootstrap()}
      const cursor = ensurePointer();
      cursor.style.transition = ${JSON.stringify(feedback === "element" ? BrowserCdp.POINTER_TRANSITION : "none")};
      cursor.style.left = "${left}px";
      cursor.style.top = "${top}px";
      if (${feedback === "move"}) return;
      cursor.style.animation = "none";
      void cursor.offsetWidth;
      cursor.style.animation = "__asterdesk_ai_cursor_press .32s ease-out";
      document.getElementById("__asterdesk_ai_pointer_ripple")?.remove();
      const host = document.body || document.documentElement;
      const ripple = document.createElement("span");
      ripple.id = "__asterdesk_ai_pointer_ripple";
      ripple.setAttribute("aria-hidden", "true");
      ripple.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;"
        + "left:${left - 20}px;top:${top - 20}px;width:40px;height:40px;box-sizing:border-box;border-radius:50%;"
        + "border:2px solid ${currentAgentCursor().fill};animation:__asterdesk_ai_click_ripple .65s ease-out forwards;";
      host.append(ripple);
      ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
    })()`;
    try {
      await this.currentLease(wc).send("Runtime.evaluate", {
        expression,
        returnByValue: true,
      });
    } catch {
      // A page can navigate immediately after a click; the input itself still
      // succeeded, and the did-navigate hook re-installs the cursor.
    }
  }

  async fill(
    wc: WebContents,
    uid: string,
    text: string,
  ): Promise<{ label: string }> {
    const label = this.labels.get(uid) ?? "";
    const lease = await this.connect(wc);
    const backendNodeId = this.requireUid(uid);
    const resolved = (await lease.send("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    }
    try {
      const result = await lease.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function (value) {
          if (!this.isConnected || this.matches(':disabled') || this.readOnly || this.closest('[inert], [aria-disabled="true"]')) throw new Error('Element is not editable');
          if (!(this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement || this.isContentEditable)) throw new Error('fill requires an input, textarea or contenteditable');
          // Set the target directly; DOM focus can cross the guest boundary and
          // blur the user's composer even without a WebContents.focus call.
          if ("value" in this) {
            const prototype = this instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
            if (!setter) throw new Error('Element has no value setter');
            setter.call(this, value);
            this.dispatchEvent(new Event("input", { bubbles: true }));
            this.dispatchEvent(new Event("change", { bubbles: true }));
            return;
          }
          this.textContent = value;
          this.dispatchEvent(new Event("input", { bubbles: true }));
        }`,
        arguments: [{ value: text }],
      }) as { exceptionDetails?: { text?: string; exception?: { description?: string } } };
      if (result.exceptionDetails) throw browserError("NOT_EDITABLE", result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "Fill failed");
    } finally { if (this.lease === lease && lease.isCurrent()) await lease.send("Runtime.releaseObject", { objectId }); }
    return { label };
  }

  async downloadHref(wc: WebContents, uid: string): Promise<unknown> {
    const lease = this.currentLease(wc);
    const backendNodeId = this.requireUid(uid);
    const resolved = await lease.send("DOM.resolveNode", { backendNodeId }) as { object?: { objectId?: string } };
    const objectId = resolved.object?.objectId;
    if (!objectId) throw browserError("NOT_FOUND", "Download link is no longer available");
    try {
      this.requireUid(uid);
      const response = await lease.send("Runtime.callFunctionOn", {
        objectId, returnByValue: true,
        functionDeclaration: "function(){return this.closest('a[href]')?.href}",
      }) as { result?: { value?: unknown } };
      return response.result?.value;
    } finally {
      if (lease.isCurrent()) await lease.send("Runtime.releaseObject", { objectId });
    }
  }

  async evaluate(wc: WebContents, expression: string): Promise<unknown> {
    const lease = await this.connect(wc);
    const result = (await lease.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as {
      result?: { value?: unknown; description?: string; type?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (result.exceptionDetails) {
      const message =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "evaluation failed";
      throw Object.assign(new Error(message), { code: "TOOL_FAILED" });
    }
    const value = result.result?.value ?? result.result?.description ?? null;
    const serialized = JSON.stringify(value);
    if (serialized && serialized.length > MAX_EVALUATE_CHARS) {
      return {
        truncated: true,
        value: serialized.slice(0, MAX_EVALUATE_CHARS),
      };
    }
    return value;
  }

  console(limit = 50): BrowserConsoleMessage[] {
    const cap = Math.min(MAX_CONSOLE_MESSAGES, Math.max(1, Math.floor(limit) || 50));
    return this.messages.slice(-cap);
  }

  requireUid(uid: string): number {
    const id = this.uids.get(uid.trim());
    if (typeof id !== "number") {
      throw Object.assign(
        new Error(`unknown or stale uid "${uid}"; call snapshot first`),
        { code: "INVALID_ARGUMENT" },
      );
    }
    return id;
  }
}
