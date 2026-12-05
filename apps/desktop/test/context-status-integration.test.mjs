import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { register, syncBuiltinESMExports } from 'node:module';
import { estimateRestoredContext, genericModelConfig } from '@asterdesk/agent-runtime';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createContextStatusReader } = await import('../electron/main/runtime/context-status.ts');
const { createSessionLaunchRuntime } = await import('../electron/main/runtime/session-launch.ts');
const { createProviderCatalogRuntime } = await import('../electron/main/runtime/provider-catalog.ts');

const idle = { status: { sessionId: 'fixture', isRunning: false } };
function fixture({ blocker, binding = {}, catalogWindow = 312000, statuses = [idle], fresh = {},
  failure, failMethod, assistant = false, vendorBinding } = {}) {
  const calls = [], logs = [], effects = [];
  let executionReached;
  const execution = new Promise(resolve => { executionReached = resolve; });
  const provider = { id: 'p', name: 'Fixture', vendorKey: 'fixture', authKind: 'api-key', hasSecret: false,
    baseUrl: 'http://127.0.0.1:1/v1', apiStyle: 'openai-chat',
    models: [{ id: 'm', contextWindow: 128000, thinkingLevels: ['off'], ...binding }] };
  const session = { id: 'fixture', updatedAt: 't', messageCount: 1, providerId: 'p', modelId: 'fixture/m',
    messages: [{ id: 'u', role: 'user', content: 'A restored question with enough text to estimate.', createdAt: '2026-01-01T00:00:00Z' }] };
  const shell = { id: 'bash', label: 'Bash', dialect: 'posix', available: true, isDefault: true };
  const host = { isAvailable: () => true, async call(method) {
    calls.push(method);
    if (method === failMethod) throw failure;
    if (method === 'session.getContext') return { session };
    if (method === 'session.get') return { session: { ...session, ...fresh } };
    if (method === 'settings.get') return {};
    if (method === 'plugins.list') return { plugins: [] };
    if (method === 'providers.list') return { providers: [provider] };
    if (method === 'commandShells.list') {
      if (blocker === 'shell') throw Object.assign(Error('private shell path'), { errorCode: 'SHELL_NOT_FOUND' });
      return { configuredId: 'bash', effective: shell, fallback: false, choices: [shell] };
    }
    if (method === 'providers.getSecret') return blocker === 'secret' ? {} : { value: 'fixture-secret' };
    if (method === 'skills.active') return { skills: [] };
    if (method === 'mcp.active') return { servers: [] };
    if (method === 'agents.active') return { subagents: [] };
    if (method === 'agents.disabledBuiltins') return { disabled: [] };
    throw Error('Unexpected host boundary: ' + method);
  } };
  const modelsDevCatalog = { ensureLoaded: async () => true, findModel: () => ({
    id: 'm', providerKey: 'fixture', name: 'Fixture model', limit: { context: catalogWindow, output: 8192 },
    modalities: { input: ['text'], output: ['text'] },
  }) };
  const catalog = createProviderCatalogRuntime({ getHost: () => host, modelsDevCatalog });
  const runtimeState = { host, sidecar: { setVendorAuthBindings() { effects.push('vendor-bindings'); } } };
  const runtime = createSessionLaunchRuntime({ runtimeState, modelsDevCatalog,
    ...catalog, logger: { app() {} }, dataDir: 'fixture', sessionProjects: new Map(),
    vendorOAuth: { async bindingFor() { effects.push('oauth'); if (vendorBinding) return vendorBinding; throw Error('Account metadata unavailable'); } },
    getWorkspacePath: () => null, pluginActiveInProject: () => true,
    isAssistantSession: async () => { effects.push('assistant'); return assistant; },
    userMcp: { setRecords() {}, toolsForProject: async () => {
      effects.push('mcp');
      if (blocker === 'mcp') { executionReached(); return new Promise(() => {}); }
      return [];
    } },
    plugins: { listLoaded: () => [], getSkills: () => [], getTools: () => [], getAgentExtensions: () => [] },
  });
  let statusReads = 0;
  const read = createContextStatusReader({ host, sidecar: { call: async method => {
    assert.equal(method, 'agent.getStatus');
    const index = statusReads++;
    if (failMethod === 'agent.getStatus' && index > 0) throw failure;
    return statuses[Math.min(index, statuses.length - 1)];
  } },
    resolveContextProvider: runtime.resolveContextProvider,
    logger: { app: (...args) => logs.push(args) },
  });
  return { read, runtime, session, provider, calls, logs, effects, execution, modelsDevCatalog };
}

// Launch may discover instruction/subagent files; keep this integration hermetic
// at the filesystem edge, never consulting a developer's home or project files.
function isolateFiles(t) {
  t.mock.method(fs, 'readFile', async () => { throw Object.assign(Error('absent fixture'), { code: 'ENOENT' }); });
  t.mock.method(fs, 'readdir', async () => []);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
for (const blocker of ['shell', 'secret', 'mcp']) {
  test(`real cold reader estimates despite unavailable ${blocker}, without execution preparation`, async t => {
    isolateFiles(t);
    const network = t.mock.method(globalThis, 'fetch', async () => { throw Error('Network forbidden'); });
    const f = fixture({ blocker });
    const result = await Promise.race([f.read('fixture'), f.execution.then(() => { throw Error('Cold read entered blocked MCP'); })]);
    assert.ok(result.status.contextTokens > 0);
    assert.equal(result.status.contextWindow, 312000);
    assert.equal(result.status.contextGeneration, 0);
    assert.deepEqual(f.calls, ['session.getContext', 'settings.get', 'providers.list', 'session.get']);
    assert.deepEqual(f.effects, []);
    assert.deepEqual(f.logs, []);
    assert.equal(network.mock.callCount(), 0);
    assert.equal(fs.readFile.mock.callCount(), 0);
    assert.equal(fs.readdir.mock.callCount(), 0);
  });
}

test('cold and full launch use the same qualified model and binding window rules', async t => {
  isolateFiles(t);
  for (const [binding, expected] of [[{}, 312000], [{ contextWindow: 64000, contextWindowSource: 'user' }, 64000],
    [{ contextWindow: 128000, contextWindowSource: 'user' }, 128000], [{ contextWindow: 64000 }, 64000],
    [{ contextWindow: 96000, contextWindowSource: 'catalog' }, 312000]]) {
    const f = fixture({ binding });
    const cold = await f.read('fixture');
    const launch = await f.runtime.resolveAgentRuntimeLaunch('fixture', f.session, {});
    assert.equal(launch.sidecarParams.taskProgressEnabled, false);
    const estimate = estimateRestoredContext(f.session.messages, undefined, launch.sidecarParams.provider);
    assert.equal(cold.status.modelId, 'fixture/m');
    assert.equal(cold.status.contextWindow, expected);
    assert.equal(cold.status.contextWindow, estimate.contextWindow);
    assert.equal(cold.status.contextTokens, estimate.contextTokens);
    assert.ok(f.calls.includes('commandShells.list'));
    assert.ok(f.calls.includes('providers.getSecret'));
    assert.ok(f.effects.includes('mcp'));
    assert.ok(f.effects.includes('vendor-bindings'));
  }
});

test('restored checkpoint generation and retained context are used, not historical provider usage', async () => {
  const f = fixture();
  f.session.messages.push({ id: 'a', role: 'assistant', content: 'Old answer', createdAt: '2026-01-01T00:00:01Z',
    usage: { input: 290000, output: 3000, total: 293000 } });
  f.session.compaction = { id: 'cp', summary: 'Task progress', throughMessageId: 'a', firstKeptMessageId: 'u',
    createdAt: '2026-01-01T00:00:02Z', tokensBefore: 293000,
    details: { generation: 3, retainedTailShape: 'recent_window' },
    retainedTail: [{ role: 'user', content: 'Keep exact original', timestamp: 1 }] };
  const result = await f.read('fixture');
  assert.equal(result.status.contextGeneration, 3);
  assert.ok(result.status.contextTokens > 0 && result.status.contextTokens < 1000);
});

test('extension cold metadata remains unknown without execution', async () => {
  const f = fixture(); f.session.providerId = 'extension-agent:fixture';
  assert.equal(await f.read('fixture'), idle);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.calls, ['session.getContext', 'settings.get', 'providers.list']);
  assert.deepEqual(f.logs, []);
});

test('OAuth cold metadata preserves account endpoint and window without launch preparation', async t => {
  isolateFiles(t);
  const binding = { apiStyle: 'openai-responses', baseUrl: 'http://127.0.0.1:1/account',
    modelConfig: { ...genericModelConfig('m', 'http://127.0.0.1:1/account'), contextWindow: 176000 } };
  const f = fixture({ vendorBinding: binding }); f.provider.authKind = 'oauth';
  const cold = await f.read('fixture');
  assert.ok(cold.status.contextTokens > 0);
  assert.equal(cold.status.contextWindow, 176000);
  assert.deepEqual(f.effects, ['oauth']);
  assert.ok(!f.calls.includes('providers.getSecret'));
  assert.ok(!f.calls.includes('commandShells.list'));
  const metadata = await f.runtime.resolveContextProvider(f.session, {});
  const launch = await f.runtime.resolveAgentRuntimeLaunch('fixture', f.session, {});
  assert.equal(metadata.apiStyle, launch.sidecarParams.provider.apiStyle);
  assert.equal(metadata.baseUrl, launch.sidecarParams.provider.baseUrl);
  assert.equal(metadata.modelConfig.contextWindow, launch.sidecarParams.provider.modelConfig.contextWindow);
  const missing = fixture(); missing.provider.authKind = 'oauth';
  assert.equal(await missing.read('fixture'), idle);
  assert.equal(missing.logs[0][3].event, 'context.estimate.model_metadata');
  assert.ok(!JSON.stringify(missing.logs).includes('Account metadata unavailable'));
});

test('real cold reconstruction retains live priority, fingerprint rejection and concurrent deduplication', async () => {
  const running = { status: { ...idle.status, isRunning: true, contextTokens: 321, contextGeneration: 4 } };
  assert.equal(await fixture({ statuses: [idle, running] }).read('fixture'), running);
  for (const status of [{ contextTokens: 0 }, { isRunning: true }, { currentTurnId: 'turn' }]) {
    const live = { status: { ...idle.status, ...status } };
    const f = fixture({ statuses: [live] });
    assert.equal(await f.read('fixture'), live);
    assert.deepEqual(f.calls, []);
  }
  for (const fresh of [{ updatedAt: 'new' }, { messageCount: 2 }, { modelId: 'other' },
    { providerId: 'other' }, { thinkingLevel: 'high' }]) {
    assert.equal(await fixture({ fresh }).read('fixture'), idle);
  }
  const f = fixture();
  const results = await Promise.all([f.read('fixture'), f.read('fixture')]);
  assert.equal(results[0], results[1]);
  assert.equal(f.calls.filter(method => method === 'providers.list').length, 1);
});

for (const [failMethod, stage] of [['session.getContext', 'history'], ['settings.get', 'settings'],
  ['providers.list', 'model_metadata'], ['agent.getStatus', 'live_status'], ['session.get', 'fingerprint']]) {
  test(`cold ${stage} failure logs only a fixed stage and allowlisted code`, async () => {
    for (const errorCode of ['HOST_UNAVAILABLE', 'RPC_TIMEOUT', 'MODEL_NOT_CONFIGURED', 'secret/private/path']) {
      const failure = Object.assign(Error('private transcript C:\\private\\secret'), { errorCode, data: { secret: 'do not log' } });
      const f = fixture({ failMethod, failure });
      assert.equal(await f.read('private-session-id'), idle);
      assert.deepEqual(f.logs, [['session', 'warn', 'cold context estimate unavailable', {
        event: `context.estimate.${stage}`,
        code: errorCode === 'secret/private/path' ? 'CONTEXT_ESTIMATE_FAILED' : errorCode,
      }]]);
    }
  });
}

test('metadata failure can retry and full launch still enforces shell, secret, OAuth and assistant restrictions', async t => {
  isolateFiles(t);
  const f = fixture();
  f.modelsDevCatalog.ensureLoaded = async () => { throw Error('private catalog path'); };
  assert.equal(await f.read('fixture'), idle);
  assert.deepEqual(f.logs[0][3], { event: 'context.estimate.model_metadata', code: 'CONTEXT_ESTIMATE_FAILED' });
  f.modelsDevCatalog.ensureLoaded = async () => true;
  assert.ok((await f.read('fixture')).status.contextTokens > 0);
  for (const [blocker, code] of [['shell', 'SHELL_NOT_FOUND'], ['secret', 'PROVIDER_SECRET_MISSING']]) {
    const blocked = fixture({ blocker });
    await assert.rejects(blocked.runtime.resolveAgentRuntimeLaunch('fixture', blocked.session, {}), { errorCode: code });
  }
  const oauth = fixture();
  oauth.provider.authKind = 'oauth';
  await assert.rejects(oauth.runtime.resolveAgentRuntimeLaunch('fixture', oauth.session, {}), { errorCode: 'MODEL_NOT_CONFIGURED' });
  assert.ok(oauth.effects.includes('oauth'));
  const assistant = fixture({ assistant: true });
  assistant.session.providerId = 'extension-agent:fixture';
  await assert.rejects(assistant.runtime.resolveAgentRuntimeLaunch('fixture', assistant.session, {}), /个人助手暂不支持扩展 Agent/);
  assert.equal(assistant.calls.includes('providers.getSecret'), false);
});

test('estimator failure is unknown with no raw error/history in diagnostics', async () => {
  const f = fixture();
  f.session.messages = { privateTranscript: 'must never appear in logs' };
  assert.equal(await f.read('fixture'), idle);
  assert.deepEqual(f.logs, [['session', 'warn', 'cold context estimate unavailable', {
    event: 'context.estimate.estimate', code: 'CONTEXT_ESTIMATE_FAILED',
  }]]);
});
