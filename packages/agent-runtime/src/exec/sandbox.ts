import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CodemodeResult, CodemodeTool } from "@earendil-works/pi-codemode";
import { EXEC_LIMITS } from "./limits.js";

declare const ASTERDESK_BUNDLED_RUNTIME: boolean | undefined;

export const EXEC_WORKER_FILE = "exec-worker.js";
export const EXEC_WASM_FILE = "quickjs.wasm";
export type ExecAssets = { workerUrl: URL; wasmPath: string };

export function bundledExecAssets(moduleUrl: string): ExecAssets {
  const workerUrl = new URL(`./${EXEC_WORKER_FILE}`, moduleUrl);
  const wasmPath = fileURLToPath(new URL(`./${EXEC_WASM_FILE}`, moduleUrl));
  if (!existsSync(workerUrl) || !existsSync(wasmPath)) {
    throw new Error("The exec worker or QuickJS WASM asset is missing from this build.");
  }
  return { workerUrl, wasmPath };
}

let activeWorkers = 0;

/** Fresh VM per call. Capacity is released on worker exit, not result delivery. */
export async function runExecSandbox(options: {
  code: string;
  tools: CodemodeTool[];
  globals: CodemodeTool[];
  timeoutMs: number;
  signal?: AbortSignal;
  assets?: ExecAssets;
}): Promise<CodemodeResult> {
  const { CodemodeSandbox, loadQuickJSWasm } = await import("@earendil-works/pi-codemode");
  const assets = options.assets ?? (
    typeof ASTERDESK_BUNDLED_RUNTIME !== "undefined" && ASTERDESK_BUNDLED_RUNTIME
      ? bundledExecAssets(import.meta.url)
      : undefined
  );
  const exits: Promise<void>[] = [];
  let closing = false;
  const sandbox = new CodemodeSandbox({
    tools: options.tools,
    globals: options.globals,
    timeoutMs: options.timeoutMs,
    memoryLimitBytes: EXEC_LIMITS.memoryLimitBytes,
    workerUrl: assets?.workerUrl ?? new URL("../../scripts/exec-worker.mjs", import.meta.url),
    ...(assets ? { wasm: loadQuickJSWasm(assets.wasmPath) } : {}),
    acquireWorker: () => {
      // WASM loading can finish after timeout/abort already settled execute().
      if (closing) throw new Error("This exec invocation has ended.");
      if (activeWorkers >= EXEC_LIMITS.maxWorkers) throw new Error("exec sandbox capacity is busy; retry after the current script finishes.");
      activeWorkers++;
      return () => { activeWorkers--; };
    },
    onWorkerStarted: (exited) => { exits.push(exited); },
  });
  try {
    return await sandbox.execute(options.code, options.signal ? { signal: options.signal } : {});
  } finally {
    closing = true;
    await sandbox.close();
    await Promise.all(exits);
  }
}
