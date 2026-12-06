import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { runExecSandbox } from "./sandbox.js";

const boundary = vi.hoisted(() => ({ load: vi.fn(), workerStarted: vi.fn() }));

vi.mock("@earendil-works/pi-codemode", async (original) => {
  const actual = await original<typeof import("@earendil-works/pi-codemode")>();
  class ObservedSandbox extends actual.CodemodeSandbox {
    constructor(options: import("@earendil-works/pi-codemode").CodemodeSandboxOptions) {
      super({ ...options, acquireWorker: () => {
        const release = options.acquireWorker?.();
        boundary.workerStarted();
        return release ?? (() => {});
      } });
    }
  }
  return { ...actual, CodemodeSandbox: ObservedSandbox, loadQuickJSWasm: boundary.load };
});

describe("exec worker startup ownership", () => {
  it.each(["timeout", "abort"])("does not launch a late worker when %s settles during WASM loading", async (reason) => {
    let finishLoading!: (wasm: WebAssembly.Module) => void;
    const loading = new Promise<WebAssembly.Module>((resolve) => { finishLoading = resolve; });
    boundary.load.mockClear();
    boundary.load.mockReturnValue(loading);
    boundary.workerStarted.mockClear();
    const controller = new AbortController();
    const running = runExecSandbox({
      code: "return 1;", tools: [], globals: [], timeoutMs: reason === "timeout" ? 20 : 20_000,
      signal: controller.signal,
      assets: { workerUrl: new URL("../../scripts/exec-worker.mjs", import.meta.url), wasmPath: "controlled-loading-fixture" },
    });
    // Allow execute() to enter the loader before cancelling it.
    await vi.waitFor(() => expect(boundary.load).toHaveBeenCalled());
    if (reason === "abort") controller.abort();
    const result = await running;
    expect(result).toMatchObject({ ok: false, error: { kind: reason === "abort" ? "aborted" : "timeout" } });
    // A valid empty WASM module suffices: no worker may consume it after close.
    finishLoading(new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])));
    await loading;
    await setImmediate();
    expect(boundary.workerStarted).not.toHaveBeenCalled();
  });
});
