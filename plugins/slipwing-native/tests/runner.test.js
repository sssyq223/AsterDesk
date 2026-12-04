"use strict";

// Runner transport tests. Every invocation spawns the real fake CLI fixture in
// tests/fixtures/fake-cli.js as a real child process; nothing here touches the
// desktop, native input, the network, or a shell.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { PassThrough } = require("node:stream");
const {
  NativeRunner,
  MAX_OUTPUT_BYTES,
  MAX_STDERR_CHARS,
  MAX_TIMEOUT_MS,
  TASKKILL_TIMEOUT_MS,
} = require("../runner.js");

const CLI = path.join(__dirname, "fixtures", "fake-cli.js");
const NODE = process.execPath;
const UNICODE_SCRIPT = '// 中文注释 🚀\nmodule.exports = "脚本正文-δ";\n';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function newRunner(t) {
  const runner = new NativeRunner();
  t.after(() => runner.stop());
  return runner;
}

function baseConfig(stateDir, patch = {}) {
  return {
    nodePath: NODE,
    cliPath: CLI,
    stateDir,
    command: "run",
    mode: "direct",
    script: "console.log('hello')",
    args: {},
    timeoutMs: 5_000,
    ...patch,
  };
}

function outcome(promise) {
  return promise.then((value) => ({ value }), (error) => ({ error }));
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

function describe(patch) {
  const seen = new WeakSet();
  return JSON.stringify(patch, (key, value) => {
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[circular]";
      seen.add(value);
    }
    return value;
  });
}

async function waitForPids(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await delay(25);
    }
  }
}

async function waitForGone(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await delay(50);
  }
  return !isAlive(pid);
}

test("version runs the original CLI and returns its text", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const result = await runner.invoke({ nodePath: NODE, cliPath: CLI, stateDir, command: "version" });

  assert.deepEqual(result, { ok: true, exitCode: 0, result: "slipwing 0.4.2", stderr: "" });
  assert.equal(runner.active, false);
  assert.deepEqual(fs.readdirSync(stateDir), []);
  // stop() on an idle runner resolves immediately.
  await runner.stop();
  assert.equal(runner.active, false);
});

test("api maps to `run --api` and keeps the parsed JSON", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const result = await runner.invoke({ nodePath: NODE, cliPath: CLI, stateDir, command: "api" });

  assert.deepEqual(result.result, { ok: true, api: ["run", "session"], entry: "api" });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
});

test("guide maps to the skill sub-command and stays text", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const withPart = await runner.invoke({
    nodePath: NODE,
    cliPath: CLI,
    stateDir,
    command: "guide",
    args: { part: "notes" },
  });
  assert.equal(typeof withPart.result, "string");
  assert.match(withPart.result, /^# slipwing skill: notes/);

  const root = await runner.invoke({ nodePath: NODE, cliPath: CLI, stateDir, command: "guide" });
  assert.match(root.result, /^# slipwing skill: root/);
});

test("run materialises inputs in a private temp dir and never puts them on argv", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);
  const args = { text: "参数-🚀", nested: { note: "秘密参数" }, list: [1, "два", null] };

  const result = await runner.invoke(
    baseConfig(stateDir, { mode: "watch", script: UNICODE_SCRIPT, args, allowFinal: true, timeoutMs: 7_000 }),
  );

  assert.equal(result.ok, true, "run must succeed");
  const report = result.result;

  // The CLI saw exactly the documented argv for a run.
  const fileArg = report.argv[report.argv.indexOf("--file") + 1];
  const argsArg = report.argv[report.argv.indexOf("--args-file") + 1];
  assert.deepEqual(report.argv, [
    "run",
    "--mode",
    "watch",
    "--file",
    fileArg,
    "--args-file",
    argsArg,
    "--timeout-ms",
    "7000",
    "--allow-final",
  ]);

  // Inputs go through files inside a unique private temp dir, not the command line.
  assert.equal(path.basename(fileArg), "script.js");
  assert.equal(path.dirname(argsArg), path.dirname(fileArg));
  assert.ok(path.dirname(fileArg).startsWith(`${stateDir}${path.sep}`), "temp dir must live under stateDir");
  assert.ok(path.basename(path.dirname(fileArg)).startsWith("slipwing-"));
  for (const entry of report.argv) {
    assert.ok(!entry.includes("脚本正文"), `script text leaked on argv: ${entry}`);
    assert.ok(!entry.includes("秘密参数"), `args leaked on argv: ${entry}`);
    assert.ok(!entry.includes("🚀"), `unicode input leaked on argv: ${entry}`);
  }

  // Unicode survives the file round trip unchanged.
  assert.equal(report.script, UNICODE_SCRIPT);
  assert.deepEqual(report.args, args);

  // Working directory, mode and defaults.
  assert.equal(fs.realpathSync(report.cwd), fs.realpathSync(stateDir));
  assert.equal(report.mode, "watch");
  assert.equal(report.timeoutMs, "7000");
  assert.equal(report.allowFinal, true);
  assert.equal(report.allowInput, false);
  assert.equal(report.browser, null, "clean browser sends no value flag");
  assert.equal(report.chrome, false, "clean browser sends no --chrome");
  assert.equal(report.space, false, "clean browser sends no --space");
  assert.equal(report.session, null);

  // stdin is ignored: fd 0 is the null device, not a pipe we never write to.
  assert.equal(report.stdinBytes, 0);

  assert.deepEqual(fs.readdirSync(stateDir), [], "temp dir is removed after the child settles");
});

test("child env is inherited except NODE_OPTIONS/NODE_PATH and gains the Slipwing home", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);
  const savedOptions = process.env.NODE_OPTIONS;
  const savedPath = process.env.NODE_PATH;
  process.env.NODE_OPTIONS = "--max-old-space-size=2048";
  process.env.NODE_PATH = "C:\\not-used";
  t.after(() => {
    if (savedOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedOptions;
    if (savedPath === undefined) delete process.env.NODE_PATH;
    else process.env.NODE_PATH = savedPath;
  });

  const result = await runner.invoke(baseConfig(stateDir));

  const env = result.result.env;
  assert.equal(env.NODE_OPTIONS, null);
  assert.equal(env.NODE_PATH, null);
  assert.equal(env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(fs.realpathSync(env.AGENT_DESKTOP_HOME), fs.realpathSync(stateDir));
});

test("run maps allow-input, browser and session flags", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const both = await runner.invoke(
    baseConfig(stateDir, { allowInput: true, allowFinal: true, browser: "chrome", session: "sess-01" }),
  );
  assert.ok(both.result.argv.includes("--allow-input"));
  assert.ok(both.result.argv.includes("--allow-final"));
  // The original CLI takes the profile as a bare boolean flag.
  assert.ok(both.result.argv.includes("--chrome"));
  assert.ok(!both.result.argv.includes("--space"));
  assert.ok(!both.result.argv.includes("--browser"), "the CLI has no --browser option");
  assert.equal(both.result.argv[both.result.argv.indexOf("--session") + 1], "sess-01");
  assert.equal(both.result.chrome, true);
  assert.equal(both.result.space, false);
  assert.equal(both.result.session, "sess-01");

  const space = await runner.invoke(baseConfig(stateDir, { browser: "space" }));
  assert.ok(space.result.argv.includes("--space"));
  assert.ok(!space.result.argv.includes("--chrome"));
  assert.ok(!space.result.argv.includes("--browser"));
  assert.equal(space.result.space, true);

  const clean = await runner.invoke(baseConfig(stateDir, { browser: "clean" }));
  assert.ok(!clean.result.argv.includes("--browser"));
  assert.ok(!clean.result.argv.includes("--chrome"));
  assert.ok(!clean.result.argv.includes("--space"));
  assert.ok(!clean.result.argv.includes("--allow-input"));
  assert.ok(!clean.result.argv.includes("--allow-final"));
  assert.ok(!clean.result.argv.includes("--session"));

  // Omitting mode falls back to the documented least-privilege default.
  const fallback = await runner.invoke(baseConfig(stateDir, { mode: undefined }));
  assert.equal(fallback.result.argv[fallback.result.argv.indexOf("--mode") + 1], "background");
  assert.equal(fallback.result.allowInput, false);
});

test("background mode with an authorized fallback grant passes allow-input on", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  // The panel grant, not the mode, decides whether real input may be used.
  const result = await runner.invoke(
    baseConfig(stateDir, { mode: "background", allowInput: true, allowFinal: true }),
  );

  assert.equal(result.ok, true);
  assert.equal(result.result.mode, "background");
  assert.equal(result.result.allowInput, true);
  assert.equal(result.result.allowFinal, true);
  assert.deepEqual(result.result.argv.slice(0, 2), ["run", "--mode"]);
});

test("the manifest node name, and only that bare name, is accepted", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  // `node` is the manifest default and must resolve through PATH.
  const result = await runner.invoke({ nodePath: "node", cliPath: CLI, stateDir, command: "version" });
  assert.equal(result.ok, true);
  assert.equal(result.result, "slipwing 0.4.2");
});

test("a nonzero CLI exit keeps the original JSON failure", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const result = await runner.invoke(
    baseConfig(stateDir, {
      args: { scenario: "fail", exitCode: 3, errorCode: "E_INPUT", message: "上屏失败" },
    }),
  );

  assert.deepEqual(result, {
    ok: false,
    exitCode: 3,
    result: { ok: false, error: { code: "E_INPUT", message: "上屏失败" } },
    stderr: "boom: E_INPUT\n",
  });
});

test("exit without output is a structured failure, not a transport error", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const result = await runner.invoke(baseConfig(stateDir, { args: { scenario: "silent", exitCode: 5 } }));

  assert.deepEqual(result, { ok: false, exitCode: 5, result: "", stderr: "fatal: no output\n" });
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test("stderr is bounded", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const result = await runner.invoke(baseConfig(stateDir, { args: { scenario: "chatter", bytes: 200 * 1024 } }));

  assert.equal(result.ok, true);
  assert.ok(result.stderr.endsWith("\n[stderr truncated]"));
  assert.equal(result.stderr.length, MAX_STDERR_CHARS + "\n[stderr truncated]".length);
});

test("invalid configuration and unknown commands never start a process", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);
  const circular = {};
  circular.self = circular;
  const notJs = path.join(__dirname, "..", "..", "..", "package.json");

  const cases = [
    [{ command: "exec" }, "command"],
    [{ command: undefined }, "command"],
    [{ mode: "turbo" }, "mode"],
    [{ cliPath: "fixtures/fake-cli.js" }, "cliPath"],
    [{ cliPath: notJs }, "cliPath"],
    [{ cliPath: path.join(stateDir, "missing.js") }, "cliPath"],
    [{ nodePath: "nodejs" }, "nodePath"],
    [{ nodePath: "cmd" }, "nodePath"],
    [{ nodePath: "fixtures/node" }, "nodePath"],
    [{ nodePath: 42 }, "nodePath"],
    [{ stateDir: path.join(stateDir, "missing") }, "stateDir"],
    [{ timeoutMs: MAX_TIMEOUT_MS + 1 }, "timeoutMs"],
    [{ timeoutMs: "5000" }, "timeoutMs"],
    [{ allowInput: "yes" }, "allowInput"],
    [{ allowFinal: 1 }, "allowFinal"],
    [{ script: "   " }, "script"],
    [{ script: 42 }, "script"],
    [{ browser: "firefox" }, "browser"],
    [{ session: "a".repeat(201) }, "session"],
    [{ session: "-rf" }, "session"],
    [{ args: circular }, "args"],
    [{ command: "guide", args: { part: "bad part!" } }, "args.part"],
  ];

  for (const [patch, field] of cases) {
    const label = describe(patch);
    await assert.rejects(
      runner.invoke(baseConfig(stateDir, patch)),
      (error) => {
        assert.equal(error.code, "INVALID_ARGUMENT", `${label} -> ${error.code}: ${error.message}`);
        assert.equal(error.details.field, field, label);
        return true;
      },
      `expected rejection for ${label}`,
    );
  }

  assert.equal(runner.active, false);
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test("a second live invocation is refused with BUSY and stop() unblocks the next one", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  const running = outcome(runner.invoke(baseConfig(stateDir, { args: { scenario: "hang" }, timeoutMs: 30_000 })));
  assert.equal(runner.active, true, "the slot is taken synchronously");

  await assert.rejects(
    runner.invoke(baseConfig(stateDir, { command: "version" })),
    (error) => {
      assert.equal(error.code, "BUSY");
      return true;
    },
  );

  await runner.stop();
  const { error } = await running;
  assert.equal(error.code, "ABORTED");
  assert.equal(runner.active, false);
  assert.deepEqual(fs.readdirSync(stateDir), []);

  const next = await runner.invoke({ nodePath: NODE, cliPath: CLI, stateDir, command: "version" });
  assert.equal(next.ok, true);
});

test("a pre-aborted signal rejects before any work", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    runner.invoke(baseConfig(stateDir), { signal: controller.signal }),
    (error) => {
      assert.equal(error.code, "ABORTED");
      return true;
    },
  );

  assert.equal(runner.active, false);
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test("cancelling kills the owned process tree and leaves no descendant", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const pidDir = tempDir(t, "slipwing-pids-");
  const pidsFile = path.join(pidDir, "pids.json");
  const runner = newRunner(t);
  const controller = new AbortController();

  const running = outcome(
    runner.invoke(
      baseConfig(stateDir, { args: { scenario: "hang", child: true, pidsFile }, timeoutMs: 30_000 }),
      { signal: controller.signal },
    ),
  );

  const pids = await waitForPids(pidsFile);
  assert.equal(typeof pids.cli, "number");
  assert.equal(typeof pids.child, "number");
  assert.ok(isAlive(pids.cli), "the CLI must be alive before cancellation");
  assert.ok(isAlive(pids.child), "the descendant must be alive before cancellation");

  controller.abort();
  const { error } = await running;

  assert.equal(error.code, "ABORTED");
  assert.equal(await waitForGone(pids.cli), true, "the CLI process must be gone");
  assert.equal(await waitForGone(pids.child), true, "the descendant process must be gone");
  assert.deepEqual(fs.readdirSync(stateDir), []);

  // stop()-style cleanup has fully settled: the next invocation is accepted.
  const next = await runner.invoke({ nodePath: NODE, cliPath: CLI, stateDir, command: "version" });
  assert.equal(next.ok, true);
});

test("the timeout budget kills the process tree", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const pidDir = tempDir(t, "slipwing-pids-");
  const pidsFile = path.join(pidDir, "pids.json");
  const runner = newRunner(t);

  const started = Date.now();
  const running = outcome(
    runner.invoke(baseConfig(stateDir, { args: { scenario: "hang", pidsFile }, timeoutMs: 500 })),
  );
  const pids = await waitForPids(pidsFile);
  const { error } = await running;

  assert.equal(error.code, "TIMEOUT");
  assert.ok(Date.now() - started < 20_000, "the watchdog must not wait for the CLI's own budget");
  assert.equal(await waitForGone(pids.cli), true);
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test("oversized output is refused and the child is killed", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  await assert.rejects(
    runner.invoke(baseConfig(stateDir, { args: { scenario: "overflow", bytes: MAX_OUTPUT_BYTES + 64 * 1024 } })),
    (error) => {
      assert.equal(error.code, "OUTPUT_LIMIT");
      return true;
    },
  );

  assert.equal(runner.active, false);
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

test("a spawn failure is a transport error, not a CLI result", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const runner = newRunner(t);

  await assert.rejects(
    runner.invoke(
      baseConfig(stateDir, { nodePath: path.join(stateDir, "does-not-exist", "node.exe"), command: "version" }),
    ),
    (error) => {
      assert.equal(error.code, "SPAWN_FAILED");
      return true;
    },
  );

  assert.equal(runner.active, false);
  assert.deepEqual(fs.readdirSync(stateDir), []);
});

// A fake ChildProcess is the seam for process-boundary failures a real pipe
// cannot produce on demand. Its pid is never a live process that a real kill
// could reach, so no test can harm an unrelated process.
function fakeChild({ pid = 999_999 } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kills = 0;
  child.kill = () => {
    child.kills += 1;
    setImmediate(() => child.emit("close", null));
    return true;
  };
  return child;
}

test("a broken output stream is a transport failure that ends the child", async (t) => {
  const stateDir = tempDir(t, "slipwing-state-");
  const child = fakeChild();
  const warnings = [];
  const runner = new NativeRunner({
    spawn: () => child,
    spawnSync: () => ({ status: 0, signal: null, error: undefined }),
    onWarning: (error) => warnings.push(error),
  });
  t.after(() => runner.stop());

  const pending = outcome(runner.invoke(baseConfig(stateDir, { command: "version" })));
  child.stdout.emit("error", Object.assign(new Error("read EPIPE"), { code: "EPIPE" }));
  const { error } = await pending;

  assert.equal(error.code, "IO_ERROR");
  assert.equal(error.details.stream, "stdout");
  assert.equal(error.details.reason, "EPIPE");
  assert.equal(child.kills, 1, "the child must be killed, not silently abandoned");
  assert.equal(warnings.length, 0, "a confirmed kill is not a cleanup warning");
  assert.equal(runner.lastCleanupError, null);
  assert.equal(runner.active, false);
});

test(
  "an unconfirmed tree kill is reported instead of claimed",
  { skip: process.platform !== "win32" ? "Windows taskkill path only" : false },
  async (t) => {
    const stateDir = tempDir(t, "slipwing-state-");
    const warnings = [];
    const taskkillCalls = [];
    // The pid is this test process, so the liveness probe is real; taskkill
    // itself is faked, so nothing is actually killed.
    const child = fakeChild({ pid: process.pid });
    const runner = new NativeRunner({
      spawn: () => child,
      spawnSync: (command, args, options) => {
        taskkillCalls.push({ command, args, options });
        return { status: 1, signal: null, error: undefined };
      },
      onWarning: (error) => warnings.push(error),
    });
    t.after(() => runner.stop());

    const controller = new AbortController();
    const pending = outcome(
      runner.invoke(baseConfig(stateDir, { command: "version" }), { signal: controller.signal }),
    );
    controller.abort();
    const { error } = await pending;

    assert.equal(error.code, "ABORTED");
    assert.equal(error.details.cleanup, "TREE_KILL_UNCONFIRMED");
    assert.equal(error.details.cleanupReason, "taskkill-exit-1");
    assert.equal(taskkillCalls.length, 1);
    assert.equal(taskkillCalls[0].command, "taskkill");
    assert.deepEqual(taskkillCalls[0].args, ["/F", "/T", "/PID", String(process.pid)]);
    assert.equal(taskkillCalls[0].options.timeout, TASKKILL_TIMEOUT_MS, "taskkill must be bounded");
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].code, "TREE_KILL_UNCONFIRMED");
    assert.equal(runner.lastCleanupError.code, "TREE_KILL_UNCONFIRMED");
  },
);

test(
  "a taskkill that cannot run is reported, not treated as a clean stop",
  { skip: process.platform !== "win32" ? "Windows taskkill path only" : false },
  async (t) => {
    const stateDir = tempDir(t, "slipwing-state-");
    const warnings = [];
    const child = fakeChild({ pid: process.pid });
    const runner = new NativeRunner({
      spawn: () => child,
      spawnSync: () => ({
        status: null,
        signal: "SIGTERM",
        error: Object.assign(new Error("spawnSync taskkill ETIMEDOUT"), { code: "ETIMEDOUT" }),
      }),
      onWarning: (error) => warnings.push(error),
    });
    t.after(() => runner.stop());

    const running = outcome(runner.invoke(baseConfig(stateDir, { args: { scenario: "hang" }, timeoutMs: 30_000 })));
    await runner.stop();
    const { error } = await running;

    assert.equal(error.code, "ABORTED");
    assert.equal(error.details.cleanup, "TREE_KILL_UNCONFIRMED");
    assert.equal(error.details.cleanupReason, "ETIMEDOUT");
    assert.equal(warnings.length, 1);
    assert.equal(runner.lastCleanupError.code, "TREE_KILL_UNCONFIRMED");
  },
);

test("cancelled output keeps already-delivered progress visible", async t => {
  const dir=tempDir(t,"slipwing-partial-");const controller=new AbortController();
  const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
  child.exitCode=null;child.signalCode=null;child.pid=undefined;
  const runner=new NativeRunner({spawn:()=>{queueMicrotask(()=>{child.stdout.write("step: click delivered\n");controller.abort();});return child;}});
  await assert.rejects(runner.invoke(baseConfig(dir),{signal:controller.signal}),e=>e.code==="ABORTED"&&e.partialOutput.includes("click delivered"));
});

test("does not forward arbitrary host environment secrets", async t => {
  const dir=tempDir(t,"slipwing-env-");const runner=newRunner(t);
  const before=process.env.SLIPWING_PRIVATE_CANARY;
  process.env.SLIPWING_PRIVATE_CANARY="must-not-reach-script";
  try {
    const result=await runner.invoke(baseConfig(dir));
    assert.equal(result.result.env.SLIPWING_PRIVATE_CANARY,null);
  } finally {
    if(before===undefined)delete process.env.SLIPWING_PRIVATE_CANARY;
    else process.env.SLIPWING_PRIVATE_CANARY=before;
  }
});

test("child errors during cancellation cannot add another taskkill", { skip: process.platform !== "win32" }, async t => {
 const dir=tempDir(t,"slipwing-kill-budget-");const child=fakeChild({pid:process.pid});let kills=0;
 const runner=new NativeRunner({spawn:()=>child,spawnSync:()=>{kills++;return {status:0};}});
 const controller=new AbortController();const pending=outcome(runner.invoke(baseConfig(dir),{signal:controller.signal}));
 controller.abort();child.emit("error",new Error("late child error"));
 await pending;assert.equal(kills,1);
});
test("tree-kill warning survives a later temporary-file warning",async()=>{
 const runner=new NativeRunner();
 runner._reportCleanupFailure(Object.assign(new Error("tree not confirmed stopped"),{code:"TREE_KILL_UNCONFIRMED"}));
 runner._reportCleanupFailure(Object.assign(new Error("temp cleanup failed"),{code:"TEMP_REMOVE_FAILED"}));
 assert.equal(runner.lastCleanupError.code,"TREE_KILL_UNCONFIRMED");
});
