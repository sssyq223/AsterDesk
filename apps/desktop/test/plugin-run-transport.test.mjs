import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginRunTransport, PLUGIN_RUN_FRAME_BYTES } = await import("../electron/main/plugin-run-transport.ts");

const flush = () => new Promise(resolve => setImmediate(resolve));
function harness({ blocked = false, ignoreKill = false, consume } = {}) {
  const child = new EventEmitter();
  const writes = [];
  child.stdin = new Writable({
    write(chunk, encoding, callback) { writes.push(String(chunk)); if (!blocked) callback(); },
    final(callback) { callback(); if (!ignoreKill) { child.exitCode = 0; child.emit("close"); } },
  });
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  const kills = [];
  child.kill = signal => { kills.push(signal ?? "SIGTERM"); if (!ignoreKill) { child.signalCode = signal ?? "SIGTERM"; child.emit("close"); } return true; };
  const messages = [];
  const errors = [];
  let launch;
  const transport = createPluginRunTransport({ onMessage: message => { messages.push(message); return consume?.(message); }, onError: code => errors.push(code) }, { entry: "D:/fake/plugin-run-sidecar.js", spawn(command, args, options) { launch = { command, args, options }; return child; } });
  return { child, transport, writes, kills, messages, errors, launch };
}

test("spawns the app executable in Node mode without profile/credential/Node injection environment", t => {
  const values = { ASTERDESK_DATA_DIR: "private-profile", OPENAI_API_KEY: "ambient-secret", NODE_OPTIONS: "--inspect", HTTP_PROXY: "http://loopback.invalid:8080" };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  Object.assign(process.env, values);
  const h = harness();
  assert.equal(h.launch.command, process.execPath);
  assert.deepEqual(h.launch.args, ["D:/fake/plugin-run-sidecar.js"]);
  assert.equal(h.launch.options.cwd, tmpdir());
  assert.equal(h.launch.options.windowsHide, true);
  assert.equal(h.launch.options.stdio, "pipe");
  assert.equal(h.launch.options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(h.launch.options.env.HTTP_PROXY, "http://loopback.invalid:8080");
  assert.equal(h.launch.options.env.ASTERDESK_DATA_DIR, undefined);
  assert.equal(h.launch.options.env.OPENAI_API_KEY, undefined);
  assert.equal(h.launch.options.env.NODE_OPTIONS, undefined);
  assert.equal(h.launch.options.env.HOME, undefined);
  assert.equal(h.launch.options.env.USERPROFILE, undefined);
  h.transport.close();
});

test("NDJSON handles split Unicode and multiple frames and sends one encoded line", () => {
  const h = harness();
  const line = Buffer.from(`${JSON.stringify({ type: "event", event: { type: "text", text: "文" } })}\n`);
  const unicode = line.indexOf(Buffer.from("文"));
  h.child.stdout.write(line.subarray(0, unicode + 1));
  h.child.stdout.write(Buffer.concat([line.subarray(unicode + 1), Buffer.from('{"type":"result","result":{}}\n')]));
  assert.deepEqual(h.messages, [{ type: "event", event: { type: "text", text: "文" } }, { type: "result", result: {} }]);
  h.transport.send({ type: "control", action: "send", messages: [{ id: "id", role: "user", content: "one\ntwo" }] });
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].split("\n").length, 2);
  h.transport.close();
  h.transport.close();
  assert.deepEqual(h.kills, []);
  assert.equal(h.child.stdin.destroyed, true);
  assert.equal(h.child.stdout.listenerCount("data"), 0);
});

test("malformed stdout fails closed without exposing raw stderr or protocol contents", () => {
  const h = harness();
  h.child.stderr.write("private-api-token and provider failure");
  h.child.stdout.write("private-api-token\n");
  assert.deepEqual(h.messages, []);
  assert.deepEqual(h.errors, ["RUN_PROTOCOL_ERROR"]);
  assert.equal(h.child.stdin.writableEnded, true);
  h.child.emit("error", new Error("another-private-token"));
  assert.equal(h.errors.length, 1);
});

test("bounds unfinished frames and complete frames and forbids frames after a result", () => {
  for (const text of ["x".repeat(PLUGIN_RUN_FRAME_BYTES + 1), `"${"x".repeat(PLUGIN_RUN_FRAME_BYTES)}"\n`, '{"type":"result"}\n{"type":"event"}\n']) {
    const h = harness();
    h.child.stdout.write(text);
    assert.deepEqual(h.errors, ["RUN_PROTOCOL_ERROR"]);
    assert.equal(h.child.stdin.writableEnded, true);
  }
});

test("EOF before a terminal result, truncated output, and process/pipe errors are terminal", async () => {
  for (const mode of ["eof", "truncated", "exit", "process", "stdin", "stdout", "stderr"]) {
    const h = harness();
    if (mode === "eof") h.child.stdout.end();
    else if (mode === "truncated") h.child.stdout.end('{"type":"result"}\n{"private":');
    else if (mode === "exit") { h.child.exitCode = 1; h.child.emit("close", 1); }
    else (mode === "process" ? h.child : h.child[mode]).emit("error", new Error("private diagnostic"));
    await flush();
    assert.deepEqual(h.errors, [mode === "truncated" ? "RUN_PROTOCOL_ERROR" : "RUN_PROCESS_FAILED"], mode);
  }
});

test("result followed by clean EOF/exit allows asynchronous Main validation", async () => {
  const h = harness();
  h.child.stdout.end('{"type":"result","result":{}}\n');
  await flush();
  h.child.exitCode = 0;
  h.child.emit("close", 0);
  assert.deepEqual(h.errors, []);
  assert.equal(h.messages.length, 1);
  h.transport.close();
});

test("outbound frames and queued writes have bounded memory", () => {
  const oversized = harness();
  assert.throws(() => oversized.transport.send({ text: "x".repeat(PLUGIN_RUN_FRAME_BYTES) }), /limit exceeded/);
  assert.deepEqual(oversized.errors, ["RUN_PROTOCOL_ERROR"]);
  const blocked = harness({ blocked: true });
  const frame = { text: "x".repeat(PLUGIN_RUN_FRAME_BYTES / 2) };
  blocked.transport.send(frame);
  blocked.transport.send(frame);
  blocked.transport.send(frame);
  assert.throws(() => blocked.transport.send(frame), /limit exceeded/);
  assert.deepEqual(blocked.errors, ["RUN_PROTOCOL_ERROR"]);
});

test("close drains cooperatively, then escalates and awaits actual exit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness({ ignoreKill: true });
  let settled = false;
  const closed = h.transport.close().then(() => { settled = true; });
  assert.equal(h.writes.at(-1), '{"type":"control","action":"stop"}\n');
  assert.deepEqual(h.kills, []);
  t.mock.timers.tick(100);
  assert.deepEqual(h.kills, ["SIGTERM"]);
  t.mock.timers.tick(250);
  assert.deepEqual(h.kills, ["SIGTERM", "SIGKILL"]);
  assert.equal(settled, false);
  h.child.stdin.emit("error", new Error("closed pipe"));
  assert.deepEqual(h.errors, []);
  h.child.emit("close");
  await closed;
  assert.equal(settled, true);
});

test("async delivery backpressures burst frames without corrupting split Unicode", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ consume: () => gate });
  const frames = Array.from({ length: 200 }, (_, i) => ({ type: "event", event: { type: "text", text: `delta-${i}-😀` } }));
  const encoded = Buffer.from(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n");
  const split = encoded.indexOf(Buffer.from("😀")) + 1;
  h.child.stdout.write(encoded.subarray(0, split));
  h.child.stdout.write(encoded.subarray(split));
  assert.equal(h.messages.length, 1);
  assert.equal(h.child.stdout.isPaused(), true);
  release();
  await flush();
  assert.deepEqual(h.messages, frames);
  assert.deepEqual(h.errors, []);
  await h.transport.close();
});

test("EOF and exit wait for already buffered async frames before classifying a missing result", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = harness({ consume: () => gate });
  const frames = [{ type: "event", event: { type: "text", text: "answer" } }, { type: "result", result: {} }];
  h.child.stdout.end(frames.map(frame => JSON.stringify(frame)).join("\n") + "\n");
  await flush();
  h.child.emit("close");
  assert.deepEqual(h.errors, []);
  release();
  await flush();
  assert.deepEqual(h.messages, frames);
  assert.deepEqual(h.errors, []);
  await h.transport.close();
});
