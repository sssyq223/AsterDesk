"use strict";
// Chrome DevTools Protocol channel.
//
// Why this exists: a CEF application answers questions about itself over CDP with
// names instead of pixels. "click the element whose data-log is btn_pc_playall"
// does not care about the screen resolution, the display scale factor, whether the
// window is on the second monitor, or whether a translucent overlay is on top.
// That is what made the pixel route slow and unreliable: observe, compare, guess,
// click at coordinates, observe again.
//
// The channel is strictly additive. Everything here returns a failure object
// instead of throwing, and every consumer must fall back to the existing semantic
// and pixel routes. A protocol channel that can fail an action is worse than none.

const { WebSocketClient } = require("./cdp-client");

const RPC_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 700;

// Ask a running app whether it speaks CDP. Cheap on purpose: a closed port is the
// normal case and must cost a refused connection, not a timeout.
async function probe(port, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: controller.signal });
    if (!response.ok) return { ok: false, code: "cdp_unavailable" };
    const version = await response.json();
    return {
      ok: true,
      port,
      protocol: String(version["Protocol-Version"] || ""),
      browser: String(version.Browser || ""),
      userAgent: String(version["User-Agent"] || ""),
      webSocketDebuggerUrl: String(version.webSocketDebuggerUrl || ""),
    };
  } catch {
    return { ok: false, code: "cdp_unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

// The page targets of an app. A CEF app usually has exactly one; WebView2 and
// Electron apps can have several, so the caller chooses by title or url.
async function pages(port, { timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: controller.signal });
    if (!response.ok) return { ok: false, code: "cdp_unavailable" };
    const list = await response.json();
    if (!Array.isArray(list)) return { ok: false, code: "cdp_unavailable" };
    return {
      ok: true,
      pages: list
        .filter((entry) => entry && entry.type === "page" && entry.webSocketDebuggerUrl)
        .map((entry) => ({
          id: String(entry.id || ""),
          title: String(entry.title || ""),
          url: String(entry.url || ""),
          webSocketDebuggerUrl: String(entry.webSocketDebuggerUrl),
        })),
    };
  } catch {
    return { ok: false, code: "cdp_unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

class CdpSession {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    socket.onText = (text) => this._onMessage(text);
    socket.onClose = (error) => this._onClose(error);
  }

  static async open(webSocketDebuggerUrl, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
    const socket = await WebSocketClient.connect(webSocketDebuggerUrl, { timeoutMs });
    return new CdpSession(socket);
  }

  _onMessage(text) {
    let message;
    try { message = JSON.parse(text); } catch { return; }
    if (!message || typeof message.id !== "number") return; // an event, not a reply
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(String(message.error.message || "cdp_error")));
    else waiter.resolve(message.result);
  }

  _onClose(error) {
    this.closed = true;
    const reason = error ? new Error(String(error.message || error)) : new Error("cdp_closed");
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
    this.pending.clear();
  }

  send(method, params = {}, { timeoutMs = RPC_TIMEOUT_MS } = {}) {
    if (this.closed) return Promise.reject(new Error("cdp_closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp_timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  // Evaluate in the page and hand back the value, not the CDP wrapper.
  async evaluate(expression, { timeoutMs = RPC_TIMEOUT_MS, returnByValue = true } = {}) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue,
      awaitPromise: true,
      userGesture: true,
    }, { timeoutMs });
    if (result && result.exceptionDetails) {
      const text = result.exceptionDetails.exception?.description
        || result.exceptionDetails.text || "cdp_exception";
      throw new Error(String(text).split("\n")[0]);
    }
    return result ? result.result?.value : undefined;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.socket.close(); } catch { /* already gone */ }
  }
}

// Find the target page for an app. CEF shells often carry a non-http scheme in the
// url ("orpheus://..."), so title is matched first and the url only as a hint.
function choosePage(list, hint = {}) {
  if (!Array.isArray(list) || !list.length) return null;
  const wantedTitle = String(hint.title || "").trim().toLowerCase();
  const wantedScheme = String(hint.scheme || "").trim().toLowerCase();
  if (wantedTitle) {
    const exact = list.find((page) => page.title.trim().toLowerCase() === wantedTitle);
    if (exact) return exact;
    const partial = list.find((page) => page.title.toLowerCase().includes(wantedTitle));
    if (partial) return partial;
  }
  if (wantedScheme) {
    const byScheme = list.find((page) => page.url.toLowerCase().startsWith(`${wantedScheme}:`));
    if (byScheme) return byScheme;
  }
  return list[0];
}

module.exports = { probe, pages, CdpSession, choosePage, RPC_TIMEOUT_MS, PROBE_TIMEOUT_MS };
