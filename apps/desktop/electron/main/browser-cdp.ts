import type { WebContents } from "electron";

/** Chrome DevTools Protocol revision attached to the work-panel guest. */
export const BROWSER_CDP_PROTOCOL = "1.3";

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
  /** Keyframes shared by the presence cursor, injected once per document. */
  private static readonly POINTER_STYLE = [
    "@keyframes __asterdesk_ai_click_ripple{0%{transform:scale(.4);opacity:.85}70%{transform:scale(1.6);opacity:.35}100%{transform:scale(2.2);opacity:0}}",
    "@keyframes __asterdesk_ai_cursor_press{0%{transform:scale(1)}45%{transform:scale(.82)}100%{transform:scale(1)}}",
    "@keyframes __asterdesk_ai_cursor_in{0%{transform:scale(.7);opacity:0}100%{transform:scale(1);opacity:1}}",
  ].join("");

  private attachedId: number | null = null;
  private attachedGuest: WebContents | null = null;
  private onDetach?: () => void;
  /** Re-installs the presence cursor after the guest commits a navigation. */
  private onGuestNavigate?: () => void;

  private static snapshotSequence = 0;
  constructor(
    private readonly connectionChanged?: (wc: WebContents, connected: boolean) => void,
    private readonly canFocusInput?: () => boolean,
    private readonly canBackgroundInput?: () => boolean,
    private readonly canBackgroundDomClick?: () => boolean,
  ) {}
  private focusEmulated = false;
  private uids = new Map<string, number>();
  /** `role "name"` per uid from the last snapshot, used to narrate actions. */
  private labels = new Map<string, string>();
  private messages: BrowserConsoleMessage[] = [];
  private onDebuggerMessage?: (
    event: unknown,
    method: string,
    params: unknown,
  ) => void;

  isAttached(wc: WebContents): boolean {
    return this.attachedId === wc.id && !wc.isDestroyed() && wc.debugger.isAttached();
  }

  async attach(wc: WebContents): Promise<void> {
    if (wc.isDestroyed()) {
      throw new Error("browser guest is not available");
    }
    if (this.isAttached(wc)) return;
    this.detach();
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach(BROWSER_CDP_PROTOCOL);
    }
    this.attachedId = wc.id;
    this.attachedGuest = wc;
    this.onDetach = () => { if (this.attachedGuest === wc) this.detach(); };
    wc.debugger.on("detach", this.onDetach);
    wc.once("destroyed", this.onDetach);
    // Presence marker: while the agent holds a debugger connection the page
    // keeps a cursor, because a native WebContentsView has no renderer cursor
    // of its own and the tab otherwise looks identical to an idle one.
    void this.installPointer(wc);
    this.onGuestNavigate = () => {
      this.uids.clear();
      this.labels.clear();
      if (this.attachedGuest === wc) void this.installPointer(wc);
    };
    wc.on("did-navigate", this.onGuestNavigate);
    wc.on("did-navigate-in-page", this.onGuestNavigate);
    this.connectionChanged?.(wc, true);
    this.onDebuggerMessage = (_event, method, params) => {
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
    };
    wc.debugger.on("message", this.onDebuggerMessage);
    try {
      await wc.debugger.sendCommand("Runtime.enable");
      await wc.debugger.sendCommand("Console.enable");
      await wc.debugger.sendCommand("Page.enable");
      await wc.debugger.sendCommand("DOM.enable");
      await wc.debugger.sendCommand("Accessibility.enable");
    } catch (error) {
      if (this.attachedGuest === wc) this.detach();
      throw error;
    }
  }

  detach(_wc?: WebContents): void {
    const wc = this.attachedGuest;
    this.attachedGuest = null;
    if (wc && this.onDetach) {
      wc.debugger.off("detach", this.onDetach);
      wc.removeListener("destroyed", this.onDetach);
    }
    if (wc && this.onDebuggerMessage) wc.debugger.off("message", this.onDebuggerMessage);
    this.onDetach = undefined;
    if (wc && this.onGuestNavigate) {
      wc.removeListener("did-navigate", this.onGuestNavigate);
      wc.removeListener("did-navigate-in-page", this.onGuestNavigate);
    }
    this.onGuestNavigate = undefined;
    // Drop the presence cursor with the connection: the page must stop looking
    // agent-controlled the moment the debugger lets go.
    if (wc && !wc.isDestroyed()) void this.removePointer(wc);
    if (wc) {
      this.connectionChanged?.(wc, false);
    }
    const target = wc && !wc.isDestroyed() ? wc : null;
    if (target?.debugger.isAttached()) {
      if (this.onDebuggerMessage) {
        target.debugger.off("message", this.onDebuggerMessage);
      }
      try {
        target.debugger.detach();
      } catch {
        // Already detached.
      }
    }
    this.onDebuggerMessage = undefined;
    this.attachedId = null;
    this.uids.clear();
    this.labels.clear();
    this.messages = [];
    this.focusEmulated = false;
  }

  private inputMode(wc: WebContents): "foreground" | "native-background" {
    if (!wc.isDestroyed() && this.isAttached(wc)) {
      if (!this.canFocusInput || this.canFocusInput()) return "foreground";
      if (this.canBackgroundInput?.()) return "native-background";
    }
    throw Object.assign(new Error("Browser input target is unavailable or unsupported"), { code: "BROWSER_INPUT_FOCUS_FAILED" });
  }

  private async prepareInput(wc: WebContents): Promise<"foreground" | "native-background"> {
    const mode = this.inputMode(wc);
    if (mode === "native-background") {
      // Target-local protocol focus: never transfer OS/native focus from the user.
      await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      this.focusEmulated = true;
    } else {
      if (this.focusEmulated) {
        await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false });
        this.focusEmulated = false;
      }
      await this.focusInputTarget(wc);
    }
    if (this.inputMode(wc) !== mode) {
      throw Object.assign(new Error("Browser input target changed during preparation"), { code: "BROWSER_INPUT_FOCUS_FAILED" });
    }
    return mode;
  }
  private async focusInputTarget(wc: WebContents): Promise<void> {
    if (this.canFocusInput && !this.canFocusInput()) {
      throw Object.assign(new Error("Background browser input is not safely supported; no foreground focus was changed"), {
        code: "BROWSER_INPUT_FOCUS_FAILED",
      });
    }
    // DOM focus alone does not transfer native focus from the embedder.
    // Chromium may otherwise deliver insertText/key events to its composer.
    if (wc.isDestroyed()) throw Object.assign(new Error("Browser input target was destroyed"), {
      code: "BROWSER_INPUT_FOCUS_FAILED",
    });
    const host = wc.hostWebContents;
    if (host?.isDestroyed()) throw Object.assign(new Error("Browser input owner was destroyed"), {
      code: "BROWSER_INPUT_FOCUS_FAILED",
    });
    if (host) {
      const focused = await host.executeJavaScript(`(() => {
        const guest = Array.from(document.querySelectorAll('#work-panel-guest-host webview'))
          .find(element => { try { return element.getWebContentsId() === ${wc.id}; } catch { return false; } });
        if (!guest || guest.dataset.inputBlocked === 'true' || getComputedStyle(guest).visibility !== 'visible' || !guest.getBoundingClientRect().width) return false;
        guest.focus();
        return document.activeElement === guest;
      })()`);
      if (!focused) throw Object.assign(new Error("Browser input guest is not visible or focusable"), {
        code: "BROWSER_INPUT_FOCUS_FAILED",
      });
    }
    if (this.canFocusInput && !this.canFocusInput()) {
      throw Object.assign(new Error("Browser input target is no longer active"), { code: "BROWSER_INPUT_FOCUS_FAILED" });
    }
    wc.focus();
    if (wc.isDestroyed() || !wc.isFocused()) {
      throw Object.assign(new Error("Browser input target could not acquire focus"), {
        code: "BROWSER_INPUT_FOCUS_FAILED",
      });
    }
  }

  async send(wc: WebContents, method: string, params?: unknown): Promise<unknown> {
    if (!isAllowedCdpMethod(method)) {
      throw Object.assign(new Error(`CDP method not allowed: ${method}`), {
        code: "PERMISSION_DENIED",
      });
    }
    await this.attach(wc);
    if (method.startsWith("Input.")) {
      const mode = await this.prepareInput(wc);
      if (this.inputMode(wc) !== mode) throw new Error("Browser input target changed before dispatch");
    }
    // Bringing a background page forward is not an input capability.
    if (method === "Page.bringToFront") await this.focusInputTarget(wc);
    return wc.debugger.sendCommand(
      method,
      (params && typeof params === "object" ? params : {}) as Record<string, unknown>,
    );
  }

  async snapshot(wc: WebContents): Promise<SnapshotResult> {
    await this.attach(wc);
    const raw = (await wc.debugger.sendCommand("Accessibility.getFullAXTree")) as {
      nodes?: AxNode[];
    };
    const flattened = flattenAxTree(Array.isArray(raw?.nodes) ? raw.nodes : [], `e${++BrowserCdp.snapshotSequence}_`);
    this.uids = flattened.uids;
    this.labels = flattened.labels;
    return {
      tree: flattened.tree,
      url: wc.getURL(),
      title: wc.getTitle(),
      labels: flattened.labels,
    };
  }

  async screenshot(
    wc: WebContents,
    input: { fullPage?: boolean } = {},
  ): Promise<{ mimeType: string; data: string }> {
    await this.attach(wc);
    let clip: { x: number; y: number; width: number; height: number; scale: number } | undefined;
    if (input.fullPage) {
      const metrics = (await wc.debugger.sendCommand("Page.getLayoutMetrics")) as {
        contentSize?: { width?: number; height?: number };
        cssContentSize?: { width?: number; height?: number };
      };
      const size = metrics.cssContentSize ?? metrics.contentSize ?? { width: 0, height: 0 };
      const width = Math.max(1, Number(size.width) || 1);
      const height = Math.max(1, Number(size.height) || 1);
      const scale = width > SCREENSHOT_MAX_WIDTH ? SCREENSHOT_MAX_WIDTH / width : 1;
      clip = { x: 0, y: 0, width, height, scale };
    }
    const result = (await wc.debugger.sendCommand("Page.captureScreenshot", {
      format: "jpeg",
      quality: 70,
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    })) as { data?: string };
    if (typeof result?.data !== "string" || !result.data) {
      throw new Error("screenshot produced no data");
    }
    return { mimeType: "image/jpeg", data: result.data };
  }

  private async backgroundDomClick(wc: WebContents, uid: string, backendNodeId: number) {
    const label = this.labels.get(uid) ?? "";
    const check = () => {
      if (!this.isAttached(wc) || !this.canBackgroundDomClick?.()) {
        throw Object.assign(new Error("Background DOM click target is no longer available"), { code: "BROWSER_INPUT_FOCUS_FAILED" });
      }
    };
    check();
    const resolved = await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId }) as { object?: { objectId?: string } };
    const objectId = resolved.object?.objectId;
    try {
      check();
      if (!objectId) throw new Error("Background DOM click could not resolve the snapshot element");
      const result = await wc.debugger.sendCommand("Runtime.callFunctionOn", {
        objectId, returnByValue: true,
        functionDeclaration: `function () {
          if (!this.isConnected || typeof this.click !== "function") throw new Error("Unsupported background DOM click element");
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
      return { x: Math.round(point.x), y: Math.round(point.y), label };
    } finally {
      // Release only this target's temporary reference, even after ownership loss.
      if (objectId && this.isAttached(wc)) {
        try { await wc.debugger.sendCommand("Runtime.releaseObject", { objectId }); }
        catch { /* Navigation may already have released this remote object. */ }
      }
    }
  }
  async click(
    wc: WebContents,
    uid: string,
  ): Promise<{ x: number; y: number; label: string }> {
    await this.attach(wc);
    const backendNodeId = this.requireUid(uid);
    if (this.canBackgroundDomClick?.()) return this.backgroundDomClick(wc, uid, backendNodeId);
    // Background native input uses target-local emulation, never foregrounding.
    const mode = await this.prepareInput(wc);
    if (mode === "foreground") await this.send(wc, "Page.bringToFront");
    await wc.debugger.sendCommand("DOM.scrollIntoViewIfNeeded", { backendNodeId });
    const model = (await wc.debugger.sendCommand("DOM.getBoxModel", { backendNodeId })) as {
      model?: { content?: number[] };
    };
    const quad = model.model?.content;
    if (!Array.isArray(quad) || quad.length < 8) {
      throw Object.assign(new Error(`no box model for ${uid}`), { code: "NOT_FOUND" });
    }
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    await this.send(wc, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
      pointerType: "mouse",
    });
    await this.send(wc, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
      pointerType: "mouse",
    });
    // Leave a pointer at the exact CDP target. Native WebContentsView input has
    // no renderer cursor overlay of its own, so without this the user sees a
    // page react but never learns where the agent clicked.
    const label = this.labels.get(uid) ?? "";
    await this.movePointer(wc, x, y, label);
    return { x: Math.round(x), y: Math.round(y), label };
  }

  /**
   * In-page script factory that guarantees the presence cursor exists.
   *
   * Declared as a snippet because it is re-run before every move and after
   * every navigation: a committed navigation wipes injected DOM, and a page
   * that rewrites `document.body` would otherwise drop the cursor.
   */
  private pointerBootstrap(): string {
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
          + "left:-9999px;top:-9999px;width:22px;height:26px;transform-origin:2px 2px;"
          + "transition:left .18s cubic-bezier(.34,1.4,.64,1),top .18s cubic-bezier(.34,1.4,.64,1);";
        // A real cursor silhouette, so the user reads it as a mouse rather than
        // a highlight ring: an arrow body plus a click ripple at its tip.
        const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        arrow.setAttribute("viewBox", "0 0 22 26");
        arrow.setAttribute("width", "22");
        arrow.setAttribute("height", "26");
        arrow.innerHTML = '<path d="M2 1.6 L2 21 L7.1 16.4 L10.4 24.2 L14.2 22.6 L11 15 L17.6 14.6 Z" fill="#111827" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round"/>';
        arrow.style.cssText = "display:block;filter:drop-shadow(0 1px 3px rgba(15,23,42,.45))";
        cursor.append(arrow);
        host.append(cursor);
      }
      return cursor;
    };`;
  }

  /**
   * Installs the presence cursor. Idempotent, and safe to call on a page that
   * has not committed a document yet.
   */
  private async installPointer(wc: WebContents): Promise<void> {
    if (wc.isDestroyed()) return;
    try {
      await wc.debugger.sendCommand("Runtime.evaluate", {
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
      await wc.debugger.sendCommand("Runtime.evaluate", {
        expression: `(() => {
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
   * The cursor lives for as long as the connection does, so this is a move and
   * not a one-shot marker: the user can always see which control the agent is
   * about to touch, not only for two seconds after one click.
   */
  private async movePointer(
    wc: WebContents,
    x: number,
    y: number,
    label = "",
  ): Promise<void> {
    const left = Math.max(0, Math.round(Number(x) || 0));
    const top = Math.max(0, Math.round(Number(y) || 0));
    const labelJson = JSON.stringify(label);
    const expression = `(() => {
      ${this.pointerBootstrap()}
      const cursor = ensurePointer();
      cursor.style.left = "${left}px";
      cursor.style.top = "${top}px";
      cursor.style.animation = "none";
      void cursor.offsetWidth;
      cursor.style.animation = "__asterdesk_ai_cursor_press .32s ease-out";
      document.getElementById("__asterdesk_ai_pointer_ripple")?.remove();
      const host = document.body || document.documentElement;
      const ripple = document.createElement("span");
      ripple.id = "__asterdesk_ai_pointer_ripple";
      ripple.setAttribute("aria-hidden", "true");
      ripple.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;"
        + "left:${left - 9}px;top:${top - 9}px;width:40px;height:40px;border-radius:50%;"
        + "border:2px solid #5186d8;animation:__asterdesk_ai_click_ripple .65s ease-out forwards;";
      host.append(ripple);
      ripple.addEventListener("animationend", () => ripple.remove(), { once: true });
      cursor.querySelector(".__asterdesk_ai_chip")?.remove();
      const text = ${labelJson};
      if (text) {
        const chip = document.createElement("span");
        chip.className = "__asterdesk_ai_chip";
        chip.setAttribute("aria-hidden", "true");
        chip.style.cssText = "position:absolute;left:18px;top:22px;max-width:320px;"
          + "padding:3px 7px;border-radius:6px;background:rgba(17,24,39,.92);color:#f9fafb;"
          + "font:500 11px/1.45 -apple-system,Segoe UI,Roboto,sans-serif;white-space:nowrap;"
          + "overflow:hidden;text-overflow:ellipsis;box-shadow:0 2px 8px rgba(15,23,42,.35)";
        chip.textContent = text;
        cursor.append(chip);
        setTimeout(() => chip.remove(), 2400);
      }
    })()`;
    try {
      await wc.debugger.sendCommand("Runtime.evaluate", {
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
    const backendNodeId = this.requireUid(uid);
    await this.attach(wc);
    const resolved = (await wc.debugger.sendCommand("DOM.resolveNode", { backendNodeId })) as {
      object?: { objectId?: string };
    };
    const objectId = resolved.object?.objectId;
    if (!objectId) {
      throw Object.assign(new Error(`could not resolve ${uid}`), { code: "NOT_FOUND" });
    }
    await wc.debugger.sendCommand("Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function (value) {
        this.focus();
        if ("value" in this) {
          this.value = value;
          this.dispatchEvent(new Event("input", { bubbles: true }));
          this.dispatchEvent(new Event("change", { bubbles: true }));
          return;
        }
        this.textContent = value;
        this.dispatchEvent(new Event("input", { bubbles: true }));
      }`,
      arguments: [{ value: text }],
    });
    return { label };
  }

  async evaluate(wc: WebContents, expression: string): Promise<unknown> {
    await this.attach(wc);
    const result = (await wc.debugger.sendCommand("Runtime.evaluate", {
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

  private requireUid(uid: string): number {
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
