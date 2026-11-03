import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
const source = readFileSync(new URL('../electron/main/runtime/context-status.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const module = { exports: {} };
let estimates = 0;
new Function('require', 'module', 'exports', code)((name) => {
  assert.equal(name, '@asterdesk/agent-runtime');
  return { estimateRestoredContext: () => { estimates++; return { contextTokens: 42000, contextImageCount: 6, contextWindow: 312000, contextGeneration: 3 }; } };
}, module, module.exports);
const { createContextStatusReader } = module.exports;
const idle = { status: { sessionId: 's', isRunning: false, pendingMessages: 0 } };
function setup({ statuses = [idle], change = false, fail = false } = {}) {
  let n = 0; const calls = []; const logs = [];
  const session = { id: 's', updatedAt: 't', messageCount: 3, modelId: 'm', providerId: 'p', messages: [], compaction: { id: 'c' } };
  return { calls, logs, read: createContextStatusReader({
    sidecar: { call: async (method) => { assert.equal(method, 'agent.getStatus'); return statuses[Math.min(n++, statuses.length - 1)]; } },
    host: { call: async (method) => { calls.push(method); if (fail) throw new Error('private message must not leak');
      if (method === 'settings.get') return {}; return { session: change && method === 'session.get' ? { ...session, updatedAt: 'new' } : session }; } },
    resolveAgentRuntimeLaunch: async () => ({ modelId: 'm', sidecarParams: { provider: { modelId: 'm' } } }),
    logger: { app: (...args) => logs.push(args) },
  }) };
}
test('cold session restores numeric estimate without a prompt or Agent creation', async () => {
  const { read, calls } = setup(); const result = await read('s');
  assert.equal(result.status.contextTokens, 42000); assert.equal(result.status.isRunning, false);
  assert.equal(result.status.contextImageCount, 6);
  assert.deepEqual(calls, ['session.getContext', 'settings.get', 'session.get']);
});
test('live runtime values and running turns never trigger cold history reads', async () => {
  for (const status of [{ ...idle.status, contextTokens: 0 }, { ...idle.status, isRunning: true }, { ...idle.status, currentTurnId: 'turn' }]) {
    const { read, calls } = setup({ statuses: [{ status }] }); assert.deepEqual(await read('s'), { status }); assert.equal(calls.length, 0);
  }
});
test('runtime starting during reconstruction wins over cold estimate', async () => {
  const running = { status: { ...idle.status, isRunning: true, contextTokens: 123 } };
  const { read } = setup({ statuses: [idle, running] }); assert.equal(await read('s'), running);
});
test('changed session fingerprint prevents stale publication', async () => {
  const { read } = setup({ change: true }); assert.equal((await read('s')).status.contextTokens, undefined);
});
test('failures remain unknown, permit retry and log no history/error payload', async () => {
  const { read, calls, logs } = setup({ fail: true }); await read('s'); await read('s');
  assert.equal(calls.length, 2); assert.equal(logs.length, 2); assert.ok(!JSON.stringify(logs).includes('private message'));
  assert.equal((await read('s')).status.contextImageCount, undefined);
});
test('concurrent reads share a single reconstruction', async () => {
  const { read, calls } = setup(); const results = await Promise.all([read('s'), read('s')]);
  assert.equal(calls.filter(x => x === 'session.getContext').length, 1); assert.equal(results[0], results[1]);
});
test('backend handles are resolved per call, so a late-bound sidecar still reconstructs', async () => {
  // Regression: the IPC layer builds this reader once at registration time, when
  // host/sidecar are still null. Capturing those values made every cold read throw
  // and the composer ring stayed blank until a prompt produced live status.
  let sidecar = null;
  let host = null;
  const read = createContextStatusReader({
    sidecar: () => sidecar,
    host: () => host,
    resolveAgentRuntimeLaunch: async () => ({ modelId: 'm', sidecarParams: { provider: { modelId: 'm' } } }),
    logger: { app: () => {} },
  });
  await assert.rejects(() => read('s'), /sidecar unavailable/);
  const session = { id: 's', updatedAt: 't', messageCount: 3, modelId: 'm', providerId: 'p', messages: [], compaction: { id: 'c' } };
  sidecar = { call: async () => idle };
  host = { call: async (method) => (method === 'settings.get' ? {} : { session }) };
  const result = await read('s');
  assert.equal(result.status.contextTokens, 42000);
  assert.equal(result.status.contextWindow, 312000);
});
