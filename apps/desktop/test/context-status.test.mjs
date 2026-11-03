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
    resolveContextProvider: async () => ({ modelId: 'm' }),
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
    resolveContextProvider: async () => ({ modelId: 'm' }),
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

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function controlledRuntime({ statusGate, historyGate } = {}) {
  const calls = [], statusCalls = [], historyEntered = deferred();
  const session = { updatedAt: 't', messageCount: 0, modelId: 'm', providerId: 'p', messages: [] };
  return {
    calls, statusCalls, historyEntered,
    sidecar: { call: async (method, { sessionId }) => {
      assert.equal(method, 'agent.getStatus');
      statusCalls.push(sessionId);
      if (statusGate) return await statusGate.promise;
      return { status: { ...idle.status, sessionId } };
    } },
    host: { call: async (method, params) => {
      calls.push([method, params?.id]);
      if (method === 'session.getContext') {
        historyEntered.resolve();
        if (historyGate) await historyGate.promise;
      }
      return method === 'settings.get' ? {} : { session: { ...session, id: params.id } };
    } },
  };
}
function controlledReader(getRuntime) {
  return createContextStatusReader({
    host: () => getRuntime().host,
    sidecar: () => getRuntime().sidecar,
    resolveContextProvider: async () => ({ modelId: 'm' }),
    logger: { app() {} },
  });
}

test('same-session reads share the initial sidecar RPC and the entire cold chain, not completed results', async () => {
  const statusGate = deferred(), historyGate = deferred();
  const runtime = controlledRuntime({ statusGate, historyGate });
  const read = controlledReader(() => runtime);
  const first = read('s'), second = read('s');
  assert.deepEqual(runtime.statusCalls, ['s']);
  statusGate.resolve(idle);
  await runtime.historyEntered.promise;
  const third = read('s');
  assert.deepEqual(runtime.statusCalls, ['s']);
  historyGate.resolve();
  const results = await Promise.all([first, second, third]);
  assert.equal(results[0], results[1]);
  assert.equal(results[0], results[2]);
  assert.equal(results[0].status.contextTokens, 42000);
  assert.deepEqual(runtime.statusCalls, ['s', 's']); // Initial read plus live-priority recheck.
  assert.deepEqual(runtime.calls, [['session.getContext', 's'], ['settings.get', undefined], ['session.get', 's']]);
  await read('s');
  assert.equal(runtime.statusCalls.length, 4);
  assert.equal(runtime.calls.length, 6);
});

test('different sessions proceed independently while another initial status RPC is pending', async () => {
  const gate = deferred();
  const runtime = controlledRuntime();
  const call = runtime.sidecar.call;
  runtime.sidecar.call = (method, params) => params.sessionId === 'blocked' ? gate.promise : call(method, params);
  const read = controlledReader(() => runtime);
  const blocked = read('blocked');
  const other = await read('other');
  assert.equal(other.status.sessionId, 'other');
  assert.equal(other.status.contextTokens, 42000);
  assert.deepEqual(runtime.calls.map(([, id]) => id), ['other', undefined, 'other']);
  const busy = { status: { sessionId: 'blocked', isRunning: true } };
  gate.resolve(busy);
  assert.equal(await blocked, busy);
});

for (const outcome of ['busy', 'runtime', 'timeout', 'error', 'sync error']) {
  test(`initial ${outcome} is shared and releases the read for retry`, async () => {
    const gate = deferred();
    const runtime = controlledRuntime({ statusGate: gate });
    const read = controlledReader(() => runtime);
    const failure = Object.assign(new Error('status failed'), { errorCode: outcome === 'timeout' ? 'RPC_TIMEOUT' : 'HOST_UNAVAILABLE' });
    if (outcome === 'sync error') runtime.sidecar.call = () => { runtime.statusCalls.push('s'); throw failure; };
    const first = read('s'), second = read('s');
    const settled = Promise.allSettled([first, second]);
    const live = { status: { ...idle.status, ...(outcome === 'busy' ? { isRunning: true } : { contextTokens: 0 }) } };
    if (outcome === 'busy' || outcome === 'runtime') gate.resolve(live);
    else gate.reject(failure);
    // The synchronous-throw path never consumes this gate.
    if (outcome === 'sync error') await gate.promise.catch(() => {});
    const results = await settled;
    assert.equal(runtime.statusCalls.length, 1);
    for (const result of results) {
      if (outcome === 'busy' || outcome === 'runtime') assert.equal(result.value, live);
      else { assert.equal(result.status, 'rejected'); assert.equal(result.reason, failure); }
    }
    assert.deepEqual(runtime.calls, []);
    runtime.sidecar.call = async () => { runtime.statusCalls.push('s'); return live; };
    assert.equal(await read('s'), live);
    assert.equal(runtime.statusCalls.length, 2);
  });
}

for (const changed of ['host', 'sidecar']) {
  for (const phase of ['initial', 'cold']) {
    test(`${changed} replacement during ${phase} read isolates old work and its cleanup`, async () => {
      const oldGate = deferred(), newGate = deferred();
      const oldRuntime = controlledRuntime(phase === 'initial' ? { statusGate: oldGate } : { historyGate: oldGate });
      const replacement = controlledRuntime({ historyGate: newGate });
      // For a sidecar-only restart the same host serves both generations.
      if (changed === 'sidecar') {
        let historyReads = 0;
        oldRuntime.host.call = async (method, params) => {
          if (method === 'session.getContext') {
            historyReads++;
            if (phase === 'cold' && historyReads === 1) {
              oldRuntime.historyEntered.resolve();
              await oldGate.promise;
            } else {
              replacement.historyEntered.resolve();
              await newGate.promise;
            }
          }
          return method === 'settings.get' ? {} : { session: { id: params.id, updatedAt: 't', messageCount: 0, messages: [] } };
        };
      }
      let current = oldRuntime;
      const read = controlledReader(() => current);
      const oldRead = read('s');
      if (phase === 'cold') await oldRuntime.historyEntered.promise;
      current = { ...oldRuntime, [changed]: replacement[changed] };
      // A host-only restart keeps the sidecar, but must still start a new RPC.
      if (phase === 'initial' && changed === 'host') {
        oldRuntime.sidecar.call = replacement.sidecar.call;
      }
      const newRead = read('s');
      await replacement.historyEntered.promise;
      // Old completion must neither return its result to the new read nor clear it.
      oldGate.resolve(phase === 'initial' ? { status: { ...idle.status, contextTokens: 7 } } : undefined);
      await oldRead;
      const before = oldRuntime.statusCalls.length + replacement.statusCalls.length;
      const duplicate = read('s');
      assert.equal(oldRuntime.statusCalls.length + replacement.statusCalls.length, before);
      newGate.resolve();
      const [fresh, shared] = await Promise.all([newRead, duplicate]);
      assert.equal(fresh, shared);
      assert.equal(fresh.status.contextTokens, 42000);
    });
  }
}
