import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const nativeRequire = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL('../../../packages/host-runtime/src/host-process.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const overloaded = { code: -32029, message: 'host RPC capacity is exhausted', data: { errorCode: 'HOST_OVERLOADED' } };
function fixture(responses) {
  let onLine, writes = 0, sequence = 0;
  const delays = [], active = new Set();
  const child = new EventEmitter();
  child.exitCode = null; child.killed = false;
  child.stderr = new EventEmitter(); child.stderr.setEncoding = () => {};
  child.stdout = new EventEmitter();
  child.stdin = { write(raw, callback) {
    const request = JSON.parse(raw);
    const error = responses[Math.min(writes++, responses.length - 1)];
    onLine(JSON.stringify({ id: request.id, ...(error ? { error } : { result: 'ok' }) }));
    callback(null);
  } };
  const sandbox = {
    exports: {}, Buffer, process, console,
    setTimeout(fn, delay) {
      const timer = {}; active.add(timer);
      if (delay < 1000) { delays.push(delay); queueMicrotask(() => { active.delete(timer); fn(); }); }
      return timer;
    },
    clearTimeout(timer) { active.delete(timer); },
    require(name) {
      if (name === 'node:child_process') return { spawn: () => child };
      if (name === 'node:crypto') return { randomUUID: () => String(++sequence) };
      if (name === '@asterdesk/shared') return {
        MAX_HOST_STDIN_LINE_BYTES: 64 * 1024 * 1024,
        ErrorCodes: { HOST_OVERLOADED: 'HOST_OVERLOADED', HOST_UNAVAILABLE: 'HOST_UNAVAILABLE' },
        stripProxyEnv: () => ({}), rpcTimeoutMs: () => 130000,
        readNdjsonLines: (_stream, callback) => { onLine = callback; return { close() {} }; },
      };
      if (name.startsWith('node:')) return nativeRequire(name);
      throw Error(`Unexpected import ${name}`);
    },
  };
  vm.runInNewContext(code, sandbox);
  const host = new sandbox.exports.HostProcess({ binaryPath: 'fake', dataDir: 'fake', onStderr() {} });
  return { host, delays, active, get writes() { return writes; } };
}

test('final overload identifies the method without exposing params or changing bounded retries', async () => {
  const f = fixture([overloaded]);
  await assert.rejects(f.host.call('session.getContext', { id: 'PRIVATE_SENTINEL', text: 'PRIVATE_BODY' }), error => {
    assert.equal(error.message, 'host RPC capacity is exhausted (session.getContext)');
    assert.equal(error.code, -32029);
    assert.equal(error.errorCode, 'HOST_OVERLOADED');
    assert.equal(error.data.errorCode, 'HOST_OVERLOADED');
    assert.doesNotMatch(`${error.stack}${JSON.stringify(error)}`, /PRIVATE_SENTINEL|PRIVATE_BODY/);
    return true;
  });
  assert.equal(f.writes, 5);
  assert.deepEqual(f.delays, [50, 100, 200, 400]);
  assert.equal(f.host.pending.size, 0);
  assert.equal(f.active.size, 0);
});

test('transient overload recovers without a new retry policy', async () => {
  const f = fixture([overloaded, null]);
  assert.equal(await f.host.call('session.get', {}), 'ok');
  assert.equal(f.writes, 2);
  assert.deepEqual(f.delays, [50]);
  assert.equal(f.host.pending.size, 0);
  assert.equal(f.active.size, 0);
});

test('non-overload failures retain their original message and are not retried', async () => {
  const f = fixture([{ code: 1003, message: 'not found', data: { errorCode: 'NOT_FOUND' } }]);
  await assert.rejects(f.host.call('session.get', {}), error => error.message === 'not found' && error.code === 1003);
  assert.equal(f.writes, 1);
  assert.deepEqual(f.delays, []);
  assert.equal(f.host.pending.size, 0);
});

test('a Host deadline preserves its error code and never replays an admitted write', async () => {
  const f = fixture([{ code: -32030, message: 'host RPC deadline exceeded', data: { errorCode: 'HOST_RPC_TIMEOUT' } }, null]);
  await assert.rejects(f.host.call('tools.execute', { toolName: 'Write' }), {
    code: -32030, errorCode: 'HOST_RPC_TIMEOUT',
  });
  assert.equal(f.writes, 1);
  assert.deepEqual(f.delays, []);
  assert.equal(f.active.size, 0);
});
