import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

export type PluginRunTransport = {
  send: (message: unknown) => void;
  close: () => void | Promise<void>;
};
export type PluginRunTransportOptions = {
  onMessage: (message: unknown) => void | Promise<void>;
  onError: (code: "RUN_PROTOCOL_ERROR" | "RUN_PROCESS_FAILED") => void;
};
export type PluginRunTransportDependencies = {
  entry?: string;
  spawn?: (command: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;
};
export const PLUGIN_RUN_FRAME_BYTES = 2 * 1024 * 1024;

export function resolvePluginRunEntry(): string {
  const candidates = [
    ...(process.resourcesPath ? [join(process.resourcesPath, "agent-runtime/plugin-run-sidecar.js")] : []),
    join(__dirname, "../../../agent-runtime/dist/plugin-run-sidecar.js"),
    join(__dirname, "../../../../packages/agent-runtime/dist/plugin-run-sidecar.js"),
  ];
  const entry = candidates.find((candidate) => existsSync(candidate));
  if (!entry) throw new Error("Plugin run runtime is unavailable.");
  return entry;
}

/** One trusted, explicit-context runtime. Never inherits profile or provider environment. */
export function createPluginRunTransport(
  options: PluginRunTransportOptions,
  dependencies: PluginRunTransportDependencies = {},
): PluginRunTransport {
  const env: NodeJS.ProcessEnv = { ELECTRON_RUN_AS_NODE: "1" };
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const child = (dependencies.spawn ?? spawn)(process.execPath, [dependencies.entry ?? resolvePluginRunEntry()], {
    cwd: tmpdir(), env, windowsHide: true, stdio: "pipe",
  });
  let closed = false;
  let exited = false;
  let terminal = false;
  let buffer = "";
  const decoder = new StringDecoder("utf8");
  let cleanup: Promise<void> | undefined;
  let resolveCleanup: (() => void) | undefined;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const destroyPipes = () => { child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); };
  const close = (): Promise<void> => {
    if (cleanup) return cleanup;
    closed = true;
    buffer = "";
    child.stdout.off("data", onData);
    child.stdout.off("end", onEnd);
    // Drain stdout/stderr until exit so a cooperative terminal write cannot block shutdown.
    child.stdout.resume();
    cleanup = new Promise<void>((resolve, reject) => {
      resolveCleanup = resolve;
      if (exited) { destroyPipes(); resolve(); return; }
      timers.push(setTimeout(() => {
        if (exited) return;
        timers.push(setTimeout(() => { if (!exited) child.kill("SIGKILL"); }, 250));
        child.kill();
      }, 100));
      timers.push(setTimeout(() => {
        destroyPipes();
        reject(new Error("Plugin run process did not exit."));
      }, 2000));
      // Stop is the only shutdown capability. No arbitrary RPC or profile flags.
      if (child.stdin.writable && !child.stdin.destroyed) child.stdin.end('{"type":"control","action":"stop"}\n');
    });
    return cleanup;
  };
  const fail = (code: "RUN_PROTOCOL_ERROR" | "RUN_PROCESS_FAILED") => {
    if (closed) return;
    void close().catch(() => { /* The owner also awaits this same shutdown promise. */ });
    options.onError(code);
  };
  let waiting = false;
  let ended = false;
  const checkEnd = () => {
    if (waiting && !terminal) return;
    if (!terminal || buffer.length > 0 || decoder.end().length > 0) fail("RUN_PROCESS_FAILED");
  };
  const consume = (text: string) => {
    if (closed) return;
    let start = 0;
    for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
      buffer += text.slice(start, end);
      if (Buffer.byteLength(buffer, "utf8") > PLUGIN_RUN_FRAME_BYTES || terminal) { fail("RUN_PROTOCOL_ERROR"); return; }
      let message: unknown;
      try { message = JSON.parse(buffer); } catch { fail("RUN_PROTOCOL_ERROR"); return; }
      buffer = "";
      if (message && typeof message === "object" && "type" in message && message.type === "result") terminal = true;
      if (terminal && text.length > end + 1) { fail("RUN_PROTOCOL_ERROR"); return; }
      let delivery: void | Promise<void>;
      try { delivery = options.onMessage(message); } catch { fail("RUN_PROTOCOL_ERROR"); return; }
      if (delivery && typeof delivery.then === "function") {
        // One in-flight frame: slow Rust checks/tools backpressure the child's pipe,
        // rather than turning a valid burst of model deltas into an unbounded queue.
        waiting = true;
        child.stdout.pause();
        const rest = text.slice(end + 1);
        void delivery.then(() => {
          if (closed) return;
          waiting = false;
          consume(rest);
          if (!closed && !waiting) {
            if (ended || exited) checkEnd();
            else child.stdout.resume();
          }
        }, () => fail("RUN_PROTOCOL_ERROR"));
        return;
      }
      if (closed) return;
      start = end + 1;
    }
    buffer += text.slice(start);
    if (Buffer.byteLength(buffer, "utf8") > PLUGIN_RUN_FRAME_BYTES) fail("RUN_PROTOCOL_ERROR");
  };
  const onData = (chunk: Buffer) => consume(decoder.write(chunk));
  const onEnd = () => { ended = true; checkEnd(); };
  child.stdout.on("data", onData);
  child.stdout.on("end", onEnd);
  // Diagnostics are deliberately drained without forwarding raw provider errors.
  child.stderr.resume();
  child.on("error", () => fail("RUN_PROCESS_FAILED"));
  child.stdin.on("error", () => fail("RUN_PROCESS_FAILED"));
  child.stdout.on("error", () => fail("RUN_PROCESS_FAILED"));
  child.stderr.on("error", () => fail("RUN_PROCESS_FAILED"));
  child.on("close", () => {
    exited = true;
    for (const timer of timers) clearTimeout(timer);
    resolveCleanup?.();
    destroyPipes();
    if (!waiting) checkEnd();
  });
  return {
    send(message) {
      if (closed || child.stdin.destroyed || !child.stdin.writable) throw new Error("Plugin run transport is closed.");
      const line = `${JSON.stringify(message)}\n`;
      if (Buffer.byteLength(line, "utf8") > PLUGIN_RUN_FRAME_BYTES || child.stdin.writableLength + Buffer.byteLength(line, "utf8") > 2 * PLUGIN_RUN_FRAME_BYTES) {
        fail("RUN_PROTOCOL_ERROR");
        throw new Error("Plugin run transport limit exceeded.");
      }
      child.stdin.write(line);
    },
    close,
  };
}
