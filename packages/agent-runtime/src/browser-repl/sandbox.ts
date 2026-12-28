import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { validateBrowserTabSelection } from "./tab-selection.js";

// Bundling puts both assets next to the runtime entry point.
declare const ASTERDESK_BUNDLED_RUNTIME: boolean | undefined;
export type BrowserReplAssets = { workerUrl: URL; wasmPath: string };
export type BrowserReplResult = {
  ok: boolean; output: string[]; value?: unknown; error?: string; reset: boolean;
};
export type BrowserReplRun = {
  code: string; timeoutMs?: number; signal?: AbortSignal;
  call: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
};
const recovery = " VM reset; browser actions already dispatched are not rolled back. Inspect the page before continuing; no automatic retry.";
let workers = 0;
const actions = new Set(["tabs", "selectTab", "navigate", "snapshot", "click", "fill", "evaluate", "console", "capabilities", "wait", "mouse", "hover", "press", "download", "viewport", "cdp"]);
// Top-level keys are closed; the native Browser boundary validates action-specific values.
const fields = new Set(["action", "tabId", "gesture", "x", "y", "toX", "toY", "steps", "deltaY", "deltaX", "title", "url", "path", "uid", "text", "expression", "limit", "snapshotAfter", "selector", "state", "timeoutMs", "waitFor", "key", "shift", "ctrl", "alt", "meta", "repeat", "operation", "downloadId", "width", "height", "deviceScaleFactor", "mobile", "touch", "reset", "method", "params"]);
type Kernel = { worker: Worker; exited: Promise<void> };
type Active = {
  id: number; controller: AbortController; queue: Promise<void>; pending: number;
  calls: number; output: string[]; chars: number; ending: boolean;
  finish: (result: BrowserReplResult) => void;
};

/** A session-local VM. Native authorization is supplied afresh for every cell. */
export class BrowserReplSandbox {
  private kernel?: Kernel;
  private active?: Active;
  private busy = false;
  private disposed = false;
  private sequence = 0;
  private idle?: ReturnType<typeof setTimeout>;
  private running?: Promise<BrowserReplResult>;
  private closing?: Promise<void>;
  private cancelling?: Promise<void>;
  constructor(private readonly options: { assets?: BrowserReplAssets } = {}) {}
  get retained(): boolean { return this.kernel !== undefined; }

  private assets(): BrowserReplAssets {
    if (this.options.assets) return this.options.assets;
    const bundled = typeof ASTERDESK_BUNDLED_RUNTIME !== "undefined" && ASTERDESK_BUNDLED_RUNTIME;
    return bundled
      ? { workerUrl: new URL("./browser-repl-worker.js", import.meta.url), wasmPath: fileURLToPath(new URL("./quickjs.wasm", import.meta.url)) }
      : { workerUrl: new URL("../../scripts/browser-repl-worker.mjs", import.meta.url), wasmPath: createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm") };
  }

  private start(): Kernel {
    if (this.kernel) return this.kernel;
    if (workers >= 4) throw new Error("Browser REPL worker capacity is busy.");
    const assets = this.assets();
    workers++;
    let worker: Worker;
    try { worker = new Worker(assets.workerUrl, { workerData: { wasmPath: assets.wasmPath } }); }
    catch (error) { workers--; throw error; }
    const kernel: Kernel = { worker, exited: Promise.resolve() };
    kernel.exited = new Promise<void>((resolve) => {
      worker.once("exit", (code) => {
        workers--;
        if (this.kernel === kernel) this.kernel = undefined;
        resolve();
        const active = this.active;
        if (active && !active.ending) active.finish(this.failure(`Browser REPL worker exited (${code}).`, true));
      });
    });
    worker.on("error", (error) => {
      this.active?.finish(this.failure(`Browser REPL worker failed: ${error.message}`, true));
    });
    this.kernel = kernel;
    return kernel;
  }

  private failure(error: string, reset = false): BrowserReplResult {
    return { ok: false, output: [...(this.active?.output ?? [])], error: error.slice(0, 2048) + (reset ? recovery : ""), reset };
  }
  private async stop(): Promise<void> {
    clearTimeout(this.idle);
    const kernel = this.kernel;
    if (!kernel) return;
    await kernel.worker.terminate();
    await kernel.exited;
  }

  async run(options: BrowserReplRun): Promise<BrowserReplResult> {
    if (this.disposed) return this.failure("Browser REPL is disposed.");
    if (this.busy || this.cancelling) return { ok: false, output: [], error: "Browser REPL is busy.", reset: false };
    if (typeof options.code !== "string" || options.code.length > 32768) return this.failure("Browser REPL code exceeds 32768 characters.");
    if (options.signal?.aborted) return this.failure("Browser REPL aborted before execution.");
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) return this.failure("Invalid Browser REPL timeout.");
    this.busy = true;
    clearTimeout(this.idle);
    let settle!: (result: BrowserReplResult) => void;
    const result = new Promise<BrowserReplResult>((resolve) => { settle = resolve; });
    this.running = result;
    const active: Active = {
      id: ++this.sequence, controller: new AbortController(), queue: Promise.resolve(),
      pending: 0, calls: 0, output: [], chars: 0, ending: false,
      finish: () => {},
    };
    this.active = active;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const abort = () => active.finish(this.failure("Browser REPL aborted.", true));
    let kernel: Kernel | undefined;
    const message = (data: unknown) => {
      if (active.ending || this.active !== active || this.kernel !== kernel) return;
      if (!data || typeof data !== "object") return active.finish(this.failure("Invalid Browser REPL protocol.", true));
      const msg = data as Record<string, unknown>;
      if (msg.id !== active.id) return; // A reply can only belong to its original cell.
      if (msg.type === "output" && typeof msg.text === "string") {
        active.chars += msg.text.length;
        if (active.chars > 65536 || active.output.length >= 256) active.finish(this.failure("Browser REPL output limit exceeded.", true));
        else active.output.push(msg.text);
      } else if (msg.type === "call") {
        this.dispatch(active, msg, options.call, kernel!);
      } else if (msg.type === "done" && typeof msg.ok === "boolean") {
        if (active.pending > 0 || msg.pending === true) {
          active.finish(this.failure("Browser REPL completed with pending browser actions; cancelled and drained.", true));
        } else if (typeof msg.value === "string" && msg.value.length > 131072) {
          active.finish(this.failure("Browser REPL result limit exceeded.", true));
        } else {
          try {
            active.finish({ ok: msg.ok, output: [...active.output], reset: false,
              ...(typeof msg.value === "string" ? { value: JSON.parse(msg.value) as unknown } : {}),
              ...(typeof msg.error === "string" ? { error: msg.error.slice(0, 2048) } : {}) });
          } catch { active.finish(this.failure("Invalid Browser REPL result protocol.", true)); }
        }
      } else if (msg.type === "fatal" && typeof msg.error === "string") {
        active.finish(this.failure(msg.error, true));
      } else active.finish(this.failure("Invalid Browser REPL message.", true));
    };
    active.finish = (outcome) => {
      if (active.ending) return;
      active.ending = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      active.controller.abort();
      void (async () => {
        // Terminate CPU/microtask loops immediately, but retain ownership until
        // both worker exit and the native callback's actual settlement.
        try {
          await Promise.all([outcome.reset ? this.stop() : Promise.resolve(), active.queue]);
        } catch (error) {
          outcome = this.failure(`Browser REPL cleanup failed: ${String(error)}`, true);
          await this.stop();
        } finally {
          kernel?.worker.removeListener("message", message);
          this.active = undefined;
          this.busy = false;
          this.running = undefined;
          if (this.kernel && !this.disposed) {
            this.idle = setTimeout(() => { void this.reset(); }, 10 * 60_000);
            this.idle.unref();
          }
          settle(outcome);
        }
      })();
    };
    timer = setTimeout(() => active.finish(this.failure("Browser REPL deadline exceeded.", true)), Math.min(options.timeoutMs ?? 60_000, 120_000));
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) abort();
    if (!active.ending) {
      try {
        kernel = this.start();
        kernel.worker.on("message", message);
        kernel.worker.postMessage({ type: "run", id: active.id, code: options.code });
      } catch (error) { active.finish(this.failure(String(error), Boolean(this.kernel))); }
    }
    return result;
  }

  private dispatch(active: Active, msg: Record<string, unknown>, call: BrowserReplRun["call"], kernel: Kernel): void {
    let args: Record<string, unknown>;
    try {
      if (typeof msg.args !== "string" || msg.args.length > 65536 || !Number.isSafeInteger(msg.callId)) throw new Error("Invalid browser call protocol.");
      const parsed: unknown = JSON.parse(msg.args);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Browser arguments must be a JSON object.");
      args = parsed as Record<string, unknown>;
      if (typeof args.action !== "string" || msg.action !== args.action ||
        (args.action === "mouse" && msg.gesture !== args.gesture) ||
        !actions.has(args.action) || Object.keys(args).some((key) => !fields.has(key))) throw new Error("Browser action or argument is not allowed.");
      validateBrowserTabSelection(args);
      if (args.action === "selectTab" && msg.tabId !== args.tabId) throw new Error("Browser tabId changed during serialization.");
      const objects: object[] = [args];
      while (objects.length) {
        const object = objects.pop()!;
        for (const [key, value] of Object.entries(object)) {
          if ((/^tab_?id$/i.test(key) && !(object === args && args.action === "selectTab" && key === "tabId")) || /^(session|turn|target)(Id|_id)?$|^webContentsId$|^browserContextId$/i.test(key)) throw new Error("Browser target/session/turn selectors are not allowed.");
          if (value && typeof value === "object") objects.push(value);
        }
      }
      if (++active.calls > 32 || active.pending >= 8) throw new Error("Browser REPL call limit exceeded.");
    } catch (error) { active.finish(this.failure(String(error), true)); return; }
    active.pending++;
    active.queue = active.queue.then(async () => {
      if (active.ending) { active.pending--; return; }
      let reply: { value?: string; error?: string };
      try {
        const value = await call(args, active.controller.signal);
        try {
          const json = JSON.stringify(value ?? null);
          if (typeof json !== "string" || json.length > 131072) throw new Error("Browser REPL browser result limit exceeded.");
          reply = { value: json };
        } catch (error) {
          active.finish(this.failure(`Invalid Browser REPL browser result: ${String(error)}`, true));
          return;
        }
      } catch (error) { reply = { error: String(error).slice(0, 2048) }; }
      finally { active.pending--; }
      if (!active.ending && this.active === active && this.kernel === kernel) {
        kernel.worker.postMessage({ type: "reply", id: active.id, callId: msg.callId, ...reply });
      }
    }).catch((error: unknown) => { active.finish(this.failure(`Browser REPL dispatch failed: ${String(error)}`, true)); });
  }

  /** Revoke a cell and bindings without permanently disposing this session. */
  cancel(): Promise<void> {
    if (this.cancelling) return this.cancelling;
    this.active?.finish(this.failure("Browser REPL cancelled.", true));
    this.cancelling = (async () => {
      try { await this.running; await this.stop(); }
      finally { this.cancelling = undefined; }
    })();
    return this.cancelling;
  }

  async reset(): Promise<void> {
    if (this.busy || this.cancelling) throw new Error("Browser REPL is busy.");
    this.busy = true;
    try { await this.stop(); } finally { this.busy = false; }
  }
  async dispose(): Promise<void> {
    if (this.closing) return this.closing;
    this.disposed = true;
    this.closing = (async () => {
      this.active?.finish(this.failure("Browser REPL disposed.", true));
      await this.running;
      await this.stop();
    })();
    return this.closing;
  }
}
