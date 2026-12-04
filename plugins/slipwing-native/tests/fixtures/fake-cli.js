"use strict";

// Fake "original Slipwing CLI" used by runner tests.
//
// It is a real process with the real command-line boundary: it receives the
// same `run` / `skill` / `--version` arguments the production CLI receives,
// reads script and args from the files the runner writes, answers with JSON or
// text, and can hold on forever so cancellation/timeout kill paths are
// exercised. It never touches the desktop, native input, the network, or the
// full environment.

const fs = require("node:fs");
const { spawn } = require("node:child_process");

const argv = process.argv.slice(2);
const ENV_KEYS = ["NODE_OPTIONS", "SLIPWING_PRIVATE_CANARY", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "AGENT_DESKTOP_HOME"];

function flag(name) {
  const index = argv.indexOf(name);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
}

function has(name) {
  return argv.includes(name);
}

function emit(value) {
  process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);
}

function holdForever() {
  setInterval(() => {}, 1000);
}

function readStdinBytes() {
  try {
    return fs.readFileSync(0, "utf8").length;
  } catch (error) {
    return `error:${error.code}`;
  }
}

function envSnapshot() {
  const picked = {};
  for (const key of ENV_KEYS) {
    picked[key] = typeof process.env[key] === "string" ? process.env[key] : null;
  }
  return picked;
}

function pump(stream, targetBytes, done) {
  const chunk = Buffer.alloc(64 * 1024, stream === process.stderr ? 0x62 : 0x61);
  let written = 0;
  const step = () => {
    while (written < targetBytes) {
      written += chunk.length;
      if (!stream.write(chunk)) {
        stream.once("drain", step);
        return;
      }
    }
    done();
  };
  step();
}

function runCli() {
  const scriptFile = flag("--file");
  const argsFile = flag("--args-file");
  const args = argsFile ? JSON.parse(fs.readFileSync(argsFile, "utf8")) : {};
  const scenario = args.scenario || "echo";

  const report = {
    argv: [...argv],
    cwd: process.cwd(),
    env: envSnapshot(),
    stdinBytes: readStdinBytes(),
    mode: flag("--mode") ?? null,
    timeoutMs: flag("--timeout-ms") ?? null,
    browser: flag("--browser") ?? null,
    chrome: has("--chrome"),
    space: has("--space"),
    session: flag("--session") ?? null,
    allowInput: has("--allow-input"),
    allowFinal: has("--allow-final"),
    script: scriptFile ? fs.readFileSync(scriptFile, "utf8") : null,
    args,
  };

  switch (scenario) {
    case "echo":
      emit(report);
      return;
    case "fail":
      emit({ ok: false, error: { code: args.errorCode || "SCRIPT_ERROR", message: args.message || "script failed" } });
      process.stderr.write(`boom: ${args.errorCode || "SCRIPT_ERROR"}\n`);
      process.exitCode = Number(args.exitCode ?? 3);
      return;
    case "silent":
      process.stderr.write("fatal: no output\n");
      process.exitCode = Number(args.exitCode ?? 5);
      return;
    case "hang": {
      const child = args.child
        ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
        : null;
      if (args.pidsFile) {
        fs.writeFileSync(args.pidsFile, JSON.stringify({ cli: process.pid, child: child ? child.pid : null }));
      }
      holdForever();
      return;
    }
    case "overflow":
      pump(process.stdout, Number(args.bytes ?? 9 * 1024 * 1024), holdForever);
      return;
    case "chatter":
      pump(process.stderr, Number(args.bytes ?? 200 * 1024), () => emit({ ok: true }));
      return;
    default:
      emit({ ok: false, error: { code: "FIXTURE_UNKNOWN_SCENARIO", message: scenario } });
      process.exitCode = 70;
  }
}

if (argv[0] === "--version") {
  emit("slipwing 0.4.2");
} else if (argv[0] === "skill") {
  emit(`# slipwing skill: ${argv[1] || "root"}\nUsage: slipwing run ...`);
} else if (argv[0] === "run" && has("--api")) {
  emit({ ok: true, api: ["run", "session"], entry: "api" });
} else if (argv[0] === "run") {
  runCli();
} else {
  process.stderr.write(`unexpected argv: ${argv.join(" ")}\n`);
  process.exitCode = 64;
}
