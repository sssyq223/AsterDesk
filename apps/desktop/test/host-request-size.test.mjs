import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const root = new URL("../../../", import.meta.url);
const nativeRequire = createRequire(import.meta.url);
const transpile = (path) => ts.transpileModule(readFileSync(new URL(path, root), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const code = transpile("packages/host-runtime/src/host-process.ts");
const limits = { exports: {} };
vm.runInNewContext(transpile("packages/shared/src/rpc-limits.ts"), limits);
const productionLimit = limits.exports.MAX_HOST_STDIN_LINE_BYTES;
const id = "00000000-0000-0000-0000-000000000000";
const method = "session.replaceMessages";
const line = (params) => JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

function fixture(limit = productionLimit) {
  let onLine;
  let writes = 0;
  let timers = 0;
  let uuidCalls = 0;
  const activeTimers = new Set();
  const child = new EventEmitter();
  child.exitCode = null;
  child.killed = false;
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.stdout = new EventEmitter();
  child.stdin = {
    write(payload, callback) {
      writes++;
      assert.equal(payload.at(-1), "\n");
      assert.ok(Buffer.byteLength(payload, "utf8") <= limit);
      onLine(JSON.stringify({ id: JSON.parse(payload).id, result: "ok" }));
      callback(null);
    },
  };
  const context = {
    exports: {}, Buffer, process, console,
    setTimeout() {
      timers++;
      const timer = {};
      activeTimers.add(timer);
      return timer;
    },
    clearTimeout(timer) { activeTimers.delete(timer); },
    require(name) {
      if (name === "node:child_process") return { spawn: () => child };
      if (name === "node:crypto") return { randomUUID: () => { uuidCalls++; return id; } };
      if (name === "@asterdesk/shared") return {
        MAX_HOST_STDIN_LINE_BYTES: limit,
        ErrorCodes: { HOST_OVERLOADED: "HOST_OVERLOADED", HOST_UNAVAILABLE: "HOST_UNAVAILABLE", LIMIT_EXCEEDED: "LIMIT_EXCEEDED" },
        stripProxyEnv: () => ({}),
        rpcTimeoutMs: () => 1000,
        readNdjsonLines: (_stream, callback) => { onLine = callback; return { close() {} }; },
      };
      if (name.startsWith("node:")) return nativeRequire(name);
      throw new Error(`Unexpected import: ${name}`);
    },
  };
  vm.runInNewContext(code, context);
  const host = new context.exports.HostProcess({ binaryPath: "fake", dataDir: "fake", onStderr() {} });
  return { host, activeTimers, get writes() { return writes; }, get timers() { return timers; }, get uuidCalls() { return uuidCalls; } };
}

async function refuses(f, params, sizeBytes, limitBytes) {
  await assert.rejects(f.host.call(method, params), (error) => {
    assert.equal(error.errorCode, "LIMIT_EXCEEDED");
    assert.equal(error.code, 1002);
    assert.equal(error.data.method, method);
    assert.equal(error.data.sizeBytes, sizeBytes);
    assert.equal(error.data.limitBytes, limitBytes);
    assert.ok(error.message.includes(method));
    assert.ok(!`${error.stack}${JSON.stringify(error)}`.includes("PRIVATE_SENTINEL"));
    return true;
  });
  assert.equal(f.writes, 0);
  assert.equal(f.timers, 0, "no request timeout or overload retry timer");
  assert.equal(f.uuidCalls, 2, "one generation and one request; no retry");
  assert.equal(f.host.pending.size, 0);
  assert.equal(f.activeTimers.size, 0);
  assert.equal(await f.host.call("app.handshake", {}), "ok");
  assert.equal(f.writes, 1);
  assert.equal(f.host.pending.size, 0);
  assert.equal(f.activeTimers.size, 0);
}

for (const extra of [-1, 0, 1]) {
  test(`ASCII request at limit ${extra >= 0 ? "+" : ""}${extra}, including newline`, async () => {
    const limit = 256;
    const params = "a".repeat(limit - Buffer.byteLength(line("")) + extra);
    const f = fixture(limit);
    if (extra > 0) await refuses(f, params, limit + extra, limit);
    else {
      assert.equal(await f.host.call(method, params), "ok");
      assert.equal(f.writes, 1);
      assert.equal(f.host.pending.size, 0);
      assert.equal(f.activeTimers.size, 0);
    }
  });
}

for (const params of ["PRIVATE_SENTINEL你好😀", 'PRIVATE_SENTINEL\n\t"\\\u0000']) {
  test(`serialized byte count handles ${params.includes("你") ? "multibyte UTF-8" : "JSON escaping"}`, async () => {
    const size = Buffer.byteLength(line(params), "utf8");
    const f = fixture(size - 1);
    await refuses(f, params, size, size - 1);
    const exact = fixture(size);
    assert.equal(await exact.host.call(method, params), "ok");
  });
}

test("production 64 MiB cap rejects before transport, without exposing payload", async () => {
  assert.equal(productionLimit, 64 * 1024 * 1024);
  const prefix = "PRIVATE_SENTINEL";
  const params = prefix + "a".repeat(productionLimit + 1 - Buffer.byteLength(line(prefix)));
  await refuses(fixture(), params, productionLimit + 1, productionLimit);
});

test("serialization exceptions reject without pending state, timers, or retries", async () => {
  const cyclic = {};
  cyclic.self = cyclic;
  for (const params of [cyclic, 1n, { toJSON() { throw new Error("serialization failed"); } }]) {
    const f = fixture();
    await assert.rejects(f.host.call(method, params));
    assert.equal(f.writes, 0);
    assert.equal(f.timers, 0);
    assert.equal(f.uuidCalls, 2);
    assert.equal(f.host.pending.size, 0);
    assert.equal(await f.host.call("app.handshake"), "ok");
    assert.equal(f.activeTimers.size, 0);
  }
});
