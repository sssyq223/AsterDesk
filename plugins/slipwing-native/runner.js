"use strict";

/**
 * Thin process transport to the unmodified original Slipwing CLI.
 *
 * This module only validates configuration, materialises `run` inputs into a
 * private working directory under the caller's stateDir, spawns the original
 * CLI, bounds/parses its output, and tears the owned process tree down again.
 * It never re-implements UIA / MCP / input behaviour and it never uses a shell.
 *
 * Contract:
 *   const runner = new NativeRunner();
 *   const outcome = await runner.invoke(config, { signal });
 *   // { ok, exitCode, result, stderr }
 *
 * Transport/validation failures reject with an Error whose `code` is one of
 * INVALID_ARGUMENT, LIMIT_EXCEEDED, BUSY, ABORTED, TIMEOUT, OUTPUT_LIMIT,
 * IO_ERROR, SPAWN_FAILED. A CLI that exits nonzero is *not* a transport
 * failure: its parsed JSON (or text) is preserved in `result` with ok:false.
 *
 * When a cancellation cannot confirm that the owned tree is gone, the
 * rejection carries `details.cleanup = "TREE_KILL_UNCONFIRMED"`, the runner's
 * `onWarning` callback fires, and `runner.lastCleanupError` keeps the failure.
 * A caller must never assume the tree died just because invoke() settled.
 */

const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const COMMANDS = Object.freeze(["run", "api", "guide", "version"]);
const MODES = Object.freeze(["background", "watch", "record", "direct"]);
const BROWSERS = Object.freeze(["clean", "chrome", "space"]);
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 90_000;
// The CLI owns its own --timeout-ms budget; this watchdog only catches a CLI
// that never returns. The plugin also aborts at its shared call deadline,
// leaving room below the Rust dispatch timeout for bounded tree cleanup.
const WATCHDOG_GRACE_MS = 2_000;
// A killed tree still has to report 'close'; past this we stop waiting for it.
const CLOSE_GRACE_MS = 3_000;
// taskkill is bounded: a hung or missing taskkill must never eat the budget.
const TASKKILL_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
const MAX_SCRIPT_BYTES = 1024 * 1024;
const MAX_ARGS_BYTES = 256 * 1024;
const MAX_SESSION_CHARS = 200;
const PART_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const JSON_COMMANDS = new Set(["run", "api"]);

function taskError(code, message, details) {
  return Object.assign(new Error(message), { code, ...(details ? { details } : {}) });
}

function invalid(field, message) {
  return taskError("INVALID_ARGUMENT", message, { field });
}

function abortedError() {
  return taskError("ABORTED", "Slipwing invocation was cancelled");
}

function timeoutError(timeoutMs) {
  return taskError("TIMEOUT", `Slipwing invocation exceeded ${timeoutMs}ms`, { timeoutMs });
}

function outputError() {
  return taskError("OUTPUT_LIMIT", `Slipwing output exceeded ${MAX_OUTPUT_BYTES} bytes`);
}

function absolutePath(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw invalid(field, `${field} must be a non-empty string`);
  }
  const resolved = value.trim();
  if (!path.isAbsolute(resolved)) throw invalid(field, `${field} must be an absolute path`);
  return path.normalize(resolved);
}

function existingFile(value, field) {
  const file = absolutePath(value, field);
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    throw invalid(field, `${field} must point at an existing file`);
  }
  if (!stat.isFile()) throw invalid(field, `${field} must be a regular file`);
  return file;
}

function existingDirectory(value, field) {
  const dir = absolutePath(value, field);
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw invalid(field, `${field} must point at an existing directory`);
  }
  if (!stat.isDirectory()) throw invalid(field, `${field} must be a directory`);
  return dir;
}

function optionalBoolean(value, field) {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw invalid(field, `${field} must be a boolean`);
  return value;
}

function guidePart(args, script) {
  if (typeof args === "string") return args;
  if (args && typeof args === "object" && !Array.isArray(args) && args.part !== undefined) {
    if (typeof args.part !== "string") throw invalid("args.part", "args.part must be a string");
    return args.part;
  }
  return typeof script === "string" && script.trim() ? script : undefined;
}

/**
 * Validates and normalises one invocation request. Everything here is pure
 * argument checking: no filesystem mutation, no process start.
 */
function parseRequest(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw invalid("config", "invoke requires a config object");
  }

  const command = config.command;
  if (typeof command !== "string" || !COMMANDS.includes(command)) {
    throw invalid("command", `command must be one of ${COMMANDS.join(", ")}`);
  }

  const cliPath = existingFile(config.cliPath, "cliPath");
  if (path.extname(cliPath).toLowerCase() !== ".js") {
    throw invalid("cliPath", "cliPath must be a JavaScript file");
  }

  // The manifest default is the bare name `node`; anything else must be an
  // absolute path so a bare name can never resolve to an unexpected program.
  let nodePath = "node";
  if (config.nodePath !== undefined && config.nodePath !== null && config.nodePath !== "") {
    if (typeof config.nodePath !== "string" || !config.nodePath.trim()) {
      throw invalid("nodePath", "nodePath must be a non-empty string");
    }
    nodePath = config.nodePath.trim() === "node" ? "node" : absolutePath(config.nodePath, "nodePath");
  }

  const stateDir = existingDirectory(config.stateDir, "stateDir");

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (config.timeoutMs !== undefined && config.timeoutMs !== null) {
    if (!Number.isInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > MAX_TIMEOUT_MS) {
      throw invalid("timeoutMs", `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS}`);
    }
    timeoutMs = config.timeoutMs;
  }

  const allowInput = optionalBoolean(config.allowInput, "allowInput");
  const allowFinal = optionalBoolean(config.allowFinal, "allowFinal");

  // The documented default for a run is `background` (least privilege); only
  // the four explicit modes are ever forwarded to the CLI.
  let mode = command === "run" ? "background" : undefined;
  if (config.mode !== undefined && config.mode !== null) {
    if (typeof config.mode !== "string" || !MODES.includes(config.mode)) {
      throw invalid("mode", `mode must be one of ${MODES.join(", ")}`);
    }
    mode = config.mode;
  }

  let browser = "clean";
  if (config.browser !== undefined && config.browser !== null && config.browser !== "") {
    if (typeof config.browser !== "string" || !BROWSERS.includes(config.browser)) {
      throw invalid("browser", `browser must be one of ${BROWSERS.join(", ")}`);
    }
    browser = config.browser;
  }

  let session;
  if (config.session !== undefined && config.session !== null && config.session !== "") {
    if (typeof config.session !== "string") throw invalid("session", "session must be a string");
    const value = config.session.trim();
    if (!value || value.length > MAX_SESSION_CHARS) {
      throw invalid("session", `session must be 1-${MAX_SESSION_CHARS} characters`);
    }
    if (CONTROL_CHARS.test(value)) throw invalid("session", "session must not contain control characters");
    if (value.startsWith("-")) throw invalid("session", "session must not start with '-'");
    session = value;
  }

  let script;
  let argsJson;
  let part;
  if (command === "run") {
    // background + allowInput is a valid explicitly authorized fallback: the
    // caller's panel grant decides whether real input may be used, not the mode.
    if (typeof config.script !== "string" || !config.script.trim()) {
      throw invalid("script", "script must be a non-empty string");
    }
    if (Buffer.byteLength(config.script, "utf8") > MAX_SCRIPT_BYTES) {
      throw taskError("LIMIT_EXCEEDED", `script exceeds ${MAX_SCRIPT_BYTES} bytes`, { field: "script" });
    }
    script = config.script;
    const argsValue = config.args === undefined ? {} : config.args;
    try {
      argsJson = JSON.stringify(argsValue, null, 2);
    } catch {
      throw invalid("args", "args must be JSON-serializable");
    }
    if (typeof argsJson !== "string") throw invalid("args", "args must be JSON-serializable");
    if (Buffer.byteLength(argsJson, "utf8") > MAX_ARGS_BYTES) {
      throw taskError("LIMIT_EXCEEDED", `args exceed ${MAX_ARGS_BYTES} bytes`, { field: "args" });
    }
  } else if (command === "guide") {
    const candidate = guidePart(config.args, config.script);
    if (candidate !== undefined) {
      const value = String(candidate).trim();
      if (!PART_PATTERN.test(value)) {
        throw invalid("args.part", "guide part must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}");
      }
      part = value;
    }
  }

  return {
    command,
    cliPath,
    nodePath,
    stateDir,
    timeoutMs,
    allowInput,
    allowFinal,
    mode,
    browser,
    session,
    script,
    argsJson,
    part,
  };
}

function buildArgv(request, files) {
  if (request.command === "run") {
    const argv = [
      request.cliPath,
      "run",
      "--mode",
      request.mode,
      "--file",
      files.scriptFile,
      "--args-file",
      files.argsFile,
      "--timeout-ms",
      String(request.timeoutMs),
    ];
    if (request.allowInput) argv.push("--allow-input");
    if (request.allowFinal) argv.push("--allow-final");
    // The original CLI takes the browser profile as its own boolean flag, not
    // as a --browser value: --chrome or --space, and nothing for a clean run.
    if (request.browser === "chrome") argv.push("--chrome");
    else if (request.browser === "space") argv.push("--space");
    if (request.session) argv.push("--session", request.session);
    return argv;
  }
  if (request.command === "api") return [request.cliPath, "run", "--api"];
  if (request.command === "guide") {
    return request.part ? [request.cliPath, "skill", request.part] : [request.cliPath, "skill"];
  }
  return [request.cliPath, "--version"];
}

function buildEnv(stateDir) {
  // Inherit only OS/runtime discovery variables, never arbitrary host secrets.
  const allowed = new Set([
    "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PATH", "PATHEXT",
    "TEMP", "TMP", "TMPDIR", "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH",
    "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
    "PROGRAMW6432", "ALLUSERSPROFILE", "COMMONPROGRAMFILES", "COMMONPROGRAMFILES(X86)",
    "LANG", "LC_ALL", "LC_CTYPE", "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"
  ]);
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (allowed.has(key.toUpperCase())) env[key] = value;
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  env.AGENT_DESKTOP_HOME = stateDir;
  return env;
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

/**
 * Ends the owned process tree.
 *
 * Returns `{ ok: true }` only when a kill actually succeeded (or the process
 * was already gone), and `{ ok: false, reason }` when the tree could not be
 * confirmed dead. A non-zero taskkill is checked against liveness: it is a
 * benign race when the process is already gone, and a real failure otherwise.
 */
function killTree(child, spawnSyncImpl = spawnSync) {
  if (!child || typeof child.pid !== "number") return { ok: true, skipped: "no-pid" };
  if (child.exitCode !== null || child.signalCode !== null) return { ok: true, skipped: "exited" };

  if (process.platform === "win32") {
    let failure;
    try {
      const result = spawnSyncImpl("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
      });
      if (result.error) failure = result.error.code || result.error.message || "taskkill-error";
      else if (result.status !== 0) failure = `taskkill-exit-${result.status}`;
    } catch (error) {
      failure = error.code || error.message || "taskkill-threw";
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
    if (!failure) return { ok: true };
    // taskkill reports "not found" when the process died between the check
    // above and the call; only a still-living pid is a real failure.
    if (!processAlive(child.pid)) return { ok: true, note: failure };
    return { ok: false, reason: failure };
  }

  // The child runs in its own process group (detached) so the group kill takes
  // descendants with it; a plain kill is the fallback when that is unsupported.
  let failure;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    failure = error.code || error.message || "group-kill-failed";
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
  if (!failure) return { ok: true };
  if (!processAlive(child.pid)) return { ok: true, note: failure };
  return { ok: false, reason: failure };
}

function boundedStderr(value) {
  if (value.length <= MAX_STDERR_CHARS) return value;
  return `${value.slice(0, MAX_STDERR_CHARS)}\n[stderr truncated]`;
}

function buildResult(command, exitCode, stdout, stderr) {
  const text = stdout.trim();
  let result = text;
  if (JSON_COMMANDS.has(command) && text) {
    try {
      result = JSON.parse(text);
    } catch {
      result = text;
    }
  }
  const payloadFailed = result !== null && typeof result === "object" && !Array.isArray(result) && result.ok === false;
  return { ok: exitCode === 0 && !payloadFailed, exitCode, result, stderr };
}

class NativeRunner {
  /**
   * @param {object} [options]
   * @param {(error: Error) => void} [options.onWarning] called for every
   *   cleanup failure (tree kill or temp dir) so the caller can surface it.
   * @param {Function} [options.spawn] test seam only; defaults to child_process.spawn.
   * @param {Function} [options.spawnSync] test seam only; defaults to child_process.spawnSync.
   */
  constructor(options = {}) {
    const { onWarning, spawn: spawnImpl, spawnSync: spawnSyncImpl } = options || {};
    if (onWarning !== undefined && onWarning !== null && typeof onWarning !== "function") {
      throw invalid("onWarning", "onWarning must be a function");
    }
    if (spawnImpl !== undefined && typeof spawnImpl !== "function") {
      throw invalid("spawn", "spawn must be a function");
    }
    if (spawnSyncImpl !== undefined && typeof spawnSyncImpl !== "function") {
      throw invalid("spawnSync", "spawnSync must be a function");
    }
    this._onWarning = onWarning || null;
    this._spawn = spawnImpl || spawn;
    this._spawnSync = spawnSyncImpl || spawnSync;
    this._current = null;
    this.lastCleanupError = null;
  }

  /** True while one invocation holds the process slot. */
  get active() {
    return this._current !== null;
  }

  async invoke(config, options = {}) {
    // Validation is synchronous, so an invalid call never takes the slot and
    // never creates a temp directory.
    const request = parseRequest(config);

    if (this._current) {
      throw taskError("BUSY", "Another Slipwing invocation is already running");
    }

    const callerSignal = options && options.signal;
    if (callerSignal && callerSignal.aborted) throw abortedError();

    const controller = new AbortController();
    let resolveSettled;
    const settled = new Promise((resolve) => {
      resolveSettled = resolve;
    });
    const record = { controller, settled, abort: (reason) => controller.abort(reason) };
    const forwardAbort = () => controller.abort();
    if (callerSignal && typeof callerSignal.addEventListener === "function") {
      callerSignal.addEventListener("abort", forwardAbort, { once: true });
    }
    this._current = record;
    this.lastCleanupError = null;

    try {
      return await this._execute(request, controller.signal);
    } finally {
      if (callerSignal && typeof callerSignal.removeEventListener === "function") {
        callerSignal.removeEventListener("abort", forwardAbort);
      }
      if (this._current === record) this._current = null;
      // Resolving only after the finally block means stop() and the next
      // invoke() cannot observe a half-torn-down invocation.
      resolveSettled();
    }
  }

  /** Cancels the live invocation and resolves once its process tree is gone. */
  async stop() {
    const current = this._current;
    if (!current) return;
    current.abort();
    await current.settled;
  }

  async _execute(request, signal) {
    let tempDir = null;
    try {
      let scriptFile;
      let argsFile;
      if (request.command === "run") {
        tempDir = this._createTempDir(request.stateDir);
        scriptFile = path.join(tempDir, "script.js");
        argsFile = path.join(tempDir, "args.json");
        writePrivateFile(scriptFile, request.script);
        writePrivateFile(argsFile, request.argsJson);
      }
      if (signal.aborted) throw abortedError();
      return await this._run(request, buildArgv(request, { scriptFile, argsFile }), signal);
    } finally {
      if (tempDir) this._removeTempDir(tempDir);
    }
  }

  /** Spawns the CLI, bounds its output, and settles only after it is gone. */
  _run(request, argv, signal) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this._spawn(request.nodePath, argv, {
          cwd: request.stateDir,
          env: buildEnv(request.stateDir),
          shell: false,
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
          // POSIX: own process group so cancellation reaches descendants.
          detached: process.platform !== "win32",
        });
      } catch (error) {
        reject(taskError("SPAWN_FAILED", "Failed to start the Slipwing CLI", { reason: error.code || "ESPWN" }));
        return;
      }

      const stdout = [];
      const stderr = [];
      let totalBytes = 0;
      let settled = false;
      let pendingFailure = null;
      let timeoutTimer;
      let closeTimer;
      let abortListener;

      const clearTimers = () => {
        clearTimeout(timeoutTimer);
        clearTimeout(closeTimer);
        if (abortListener && signal && typeof signal.removeEventListener === "function") {
          signal.removeEventListener("abort", abortListener);
          abortListener = null;
        }
      };

      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimers();
        if (error) {
          // Preserve bounded partial evidence from interrupted native runs.
          error.partialOutput = Buffer.concat(stdout).toString("utf8");
          error.partialStderr = Buffer.concat(stderr).toString("utf8").slice(-MAX_STDERR_CHARS);
          reject(error);
        }
        else resolve(value);
      };

      // A tree we could not confirm dead is never reported as a clean cancel.
      const recordKillFailure = (failure, killed) => {
        const reason = killed.reason || "unknown";
        failure.details = { ...(failure.details || {}), cleanup: "TREE_KILL_UNCONFIRMED", cleanupReason: reason };
        this._reportCleanupFailure(
          taskError("TREE_KILL_UNCONFIRMED", "The Slipwing process tree could not be confirmed stopped", { reason }),
        );
      };

      const requestStop = (error) => {
        if (settled || pendingFailure) return;
        pendingFailure = error;
        if (typeof child.pid !== "number") {
          finish(error);
          return;
        }
        const killed = killTree(child, this._spawnSync);
        if (!killed.ok) recordKillFailure(error, killed);
        // A killed tree normally still reports 'close'; never hang on it.
        closeTimer = setTimeout(() => {
          const retried = killTree(child, this._spawnSync);
          if (!retried.ok) recordKillFailure(error, retried);
          finish(error);
        }, CLOSE_GRACE_MS);
      };

      const onChunk = (sink) => (chunk) => {
        if (settled || pendingFailure) return;
        totalBytes += chunk.length;
        if (totalBytes > MAX_OUTPUT_BYTES) {
          requestStop(outputError());
          return;
        }
        sink.push(chunk);
      };

      // A broken output pipe is a transport failure: stop owning the child
      // instead of silently reading a truncated answer.
      const onStreamError = (stream) => (error) => {
        if (settled) return;
        requestStop(
          taskError("IO_ERROR", `Slipwing ${stream} stream failed`, {
            stream,
            reason: (error && error.code) || "EIO",
          }),
        );
      };

      if (child.stdout) {
        child.stdout.on("data", onChunk(stdout));
        child.stdout.on("error", onStreamError("stdout"));
      }
      if (child.stderr) {
        child.stderr.on("data", onChunk(stderr));
        child.stderr.on("error", onStreamError("stderr"));
      }

      child.on("error", (error) => {
        if (settled) return;
        // Reuse the same bounded cancellation path. A later child error must
        // not add a third synchronous taskkill while cancellation is pending.
        requestStop(taskError("SPAWN_FAILED", "Failed to start the Slipwing CLI", {
          reason: (error && error.code) || "ESPWN",
        }));
      });

      child.on("close", (code) => {
        if (settled) return;
        if (pendingFailure) {
          finish(pendingFailure);
          return;
        }
        const exitCode = typeof code === "number" ? code : null;
        const out = Buffer.concat(stdout).toString("utf8");
        const err = boundedStderr(Buffer.concat(stderr).toString("utf8"));
        finish(null, buildResult(request.command, exitCode, out, err));
      });

      timeoutTimer = setTimeout(
        () => requestStop(timeoutError(request.timeoutMs)),
        request.timeoutMs + WATCHDOG_GRACE_MS,
      );

      abortListener = () => requestStop(abortedError());
      if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener("abort", abortListener, { once: true });
        // Cover an abort that landed between the pre-spawn check and this wiring.
        if (signal.aborted) requestStop(abortedError());
      }
    });
  }

  _reportCleanupFailure(error) {
    // Keep an unconfirmed live tree more prominent than a later temp-file error.
    if (this.lastCleanupError?.code !== "TREE_KILL_UNCONFIRMED") this.lastCleanupError = error;
    if (!this._onWarning) return;
    try {
      this._onWarning(error);
    } catch {
      // A throwing warning handler must not replace the invocation outcome.
    }
  }

  _createTempDir(stateDir) {
    try {
      return fs.mkdtempSync(path.join(stateDir, "slipwing-"));
    } catch (error) {
      throw taskError("IO_ERROR", "Failed to create the Slipwing working directory", {
        reason: error.code || "EIO",
      });
    }
  }

  _removeTempDir(dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch (error) {
      // Never mask the invocation outcome, but keep the failure observable.
      this._reportCleanupFailure(
        taskError("TEMP_REMOVE_FAILED", "Failed to remove the Slipwing working directory", {
          reason: error.code || "EIO",
        }),
      );
    }
  }
}

function writePrivateFile(file, content) {
  try {
    fs.writeFileSync(file, content, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    throw taskError("IO_ERROR", "Failed to write a Slipwing input file", { reason: error.code || "EIO" });
  }
}

module.exports = {
  NativeRunner,
  COMMANDS,
  MODES,
  BROWSERS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  TASKKILL_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  MAX_STDERR_CHARS,
  MAX_SCRIPT_BYTES,
  MAX_ARGS_BYTES,
};
