import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import { register, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { createSessionLaunchRuntime } = await import('../electron/main/runtime/session-launch.ts');
const { FileTaskStore } = await import('../electron/main/services/assistant-tasks.ts');
const collaborationTool = 'plugin_pi_session_orchestrator_SessionTask';

async function fixture(t, corrupt) {
  const root = await fs.mkdtemp(join(process.env.PI_SCRATCH_DIR, 'assistant-identity-launch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const assistantDir = join(root, 'assistant');
  await fs.mkdir(assistantDir);
  const files = {
    'controller.json': JSON.stringify({ version: 1, primarySessionId: 'assistant', sessions: [{ sessionId: 'assistant' }], registrations: [], reports: [] }),
    'tasks.json': JSON.stringify({ version: 1, tasks: [] }),
  };
  files[corrupt] = '{}';
  for (const [name, body] of Object.entries(files)) await fs.writeFile(join(assistantDir, name), body);
  const calls = [];
  let response, failure;
  const provider = { id: 'fixture', name: 'Fixture', authKind: 'none', apiStyle: 'openai-chat', baseUrl: 'http://127.0.0.1:1/v1', models: [{ id: 'model', thinkingLevels: ['off'] }] };
  const shell = { id: 'windows-powershell', label: 'PowerShell', dialect: 'powershell', available: true, isDefault: true };
  const host = { isAvailable: () => true, async call(method, params) {
    calls.push([method, params]);
    if (method === 'session.assistant.is') {
      if (failure) throw failure;
      return response ?? { isAssistant: ['assistant', 'legacy'].includes(params.sessionId) };
    }
    if (method === 'commandShells.list') return { configuredId: shell.id, effective: shell, fallback: false, choices: [shell] };
    if (method === 'plugins.list') return { plugins: [] };
    if (method === 'providers.list') return { providers: [provider] };
    if (method === 'providers.getSecret') return {};
    if (method === 'agents.active') return { subagents: [] };
    if (method === 'skills.active') return { skills: [] };
    if (method === 'mcp.active') return { servers: [] };
    if (method === 'projects.list') return { projects: [] };
    throw Error('Unexpected Host call ' + method);
  } };
  const unexpected = () => { throw Error('Unexpected task side effect'); };
  const controller = createAssistantController({
    dataDir: root, host: () => host, available: () => true, changed: unexpected, log: unexpected,
    collaboration: { createDesktopTaskGrant: unexpected, dispatchTaskGrant: unexpected, cancelDesktopTask: unexpected, drain: unexpected },
  });
  const catalog = [
    { pluginId: 'pi.session-orchestrator', fullName: collaborationTool, schema: { type: 'object' }, risk: 'medium', planSafeActions: ['list'] },
    { pluginId: 'pi.browser', fullName: 'plugin_pi_browser_Browser' },
    { pluginId: 'out-of-scope', fullName: 'plugin_out_of_scope_Execute' },
  ];
  const runtime = createSessionLaunchRuntime({
    runtimeState: { host }, isAssistantSession: id => controller.isAssistantSession(id),
    logger: { app() {} }, userMcp: { setRecords() {}, toolsForProject: async () => [{ fullName: 'mcp_execute' }] },
    plugins: { listLoaded: () => [], getSkills: () => [], getTools: () => catalog, getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir: root, vendorOAuth: {},
    modelsDevCatalog: { ensureLoaded: async () => {}, findModel: () => undefined },
    getWorkspacePath: () => root, pluginActiveInProject: id => id !== 'out-of-scope',
    bindingForModel: (row, id) => row.models.find(m => m.id === id), modelsDevModelFor: () => undefined,
    normalizeThinkingLevel: () => 'off',
  });
  return { root, files, controller, calls, catalog, resolveProfileProvider: runtime.resolveProfileProvider,
    fail(error) { failure = error; }, respond(value) { response = value; },
    launch: id => runtime.resolveAgentRuntimeLaunch(id, { providerId: provider.id, modelId: 'model', mode: 'agent', permissionMode: 'ask' }, { assistantPersona: 'Only the assistant' }),
  };
}

for (const corrupt of ['controller.json', 'tasks.json', 'restart.json']) {
  test(`real nonproject launch bypasses corrupt ${corrupt}; assistant policy and task failure remain intact`, async t => {
    const f = await fixture(t, corrupt);
    const diskReads = [];
    const originalRead = fs.readFile;
    t.mock.method(fs, 'readFile', async (path, ...args) => {
      if (String(path).startsWith(join(f.root, 'assistant'))) diskReads.push(path);
      return originalRead(path, ...args);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    const taskLoads = t.mock.method(FileTaskStore.prototype, 'load');
    assert.equal(await f.controller.isAssistantSession('ordinary'), false);
    assert.equal(await f.controller.isAssistantSession('assistant'), true);
    assert.equal(await f.controller.isAssistantSession('legacy'), true, 'Host identity need not be in the local index');
    assert.deepEqual(f.calls, ['ordinary', 'assistant', 'legacy'].map(sessionId => ['session.assistant.is', { sessionId }]));

    const ordinary = (await f.launch('ordinary')).sidecarParams;
    assert.equal(ordinary.assistantCoordinator, false);
    assert.equal(ordinary.taskProgressEnabled, false);
    assert.equal(ordinary.assistantPersona, undefined);
    assert.equal(ordinary.allowSubagents, true);
    assert.deepEqual(ordinary.pluginTools.map(tool => tool.name), [collaborationTool, 'plugin_pi_browser_Browser', 'mcp_execute']);
    const assistant = (await f.launch('assistant')).sidecarParams;
    assert.equal(assistant.assistantCoordinator, true);
    assert.equal(assistant.taskProgressEnabled, false);
    assert.equal(assistant.assistantPersona, 'Only the assistant');
    assert.equal(assistant.allowSubagents, false);
    assert.deepEqual(assistant.pluginTools.map(tool => tool.name), ['send_voice', 'AssistantReminder', 'AssistantStatus', 'AssistantProposeTask', collaborationTool]);
    assert.equal(assistant.pluginTools.find(tool => tool.name === collaborationTool).parameters, f.catalog[0].schema);
    assert.deepEqual(assistant.pluginTools.find(tool => tool.name === collaborationTool).planSafeActions, ['list']);
    assert.deepEqual(assistant.pluginSkills, []);
    assert.deepEqual(assistant.trustedExtensions, []);
    assert.deepEqual(diskReads, [], 'classification/launch must not read controller, task, or restart state');
    assert.equal(taskLoads.mock.callCount(), 0);
    assert.equal(f.calls.some(([method]) => /register|restart|session.create/.test(method)), false);

    const error = corrupt === 'tasks.json' ? /Invalid assistant task ledger; refusing to reset it/ : corrupt === 'controller.json' ? /助手任务登记文件损坏/ : /助手重启记录无效/;
    await assert.rejects(f.controller.managementStatus('assistant'), error);
    await assert.rejects(f.controller.snapshot(), error);
    await assert.rejects(f.controller.tick(), error);
    assert.ok(diskReads.length > 0);
    if (corrupt === 'tasks.json') assert.ok(taskLoads.mock.callCount() > 0);
    assert.equal(await f.controller.isAssistantSession('assistant'), true, 'task load failure cannot downgrade identity');
    for (const [name, body] of Object.entries(f.files)) assert.equal(await originalRead(join(f.root, 'assistant', name), 'utf8'), body);
    assert.deepEqual((await fs.readdir(join(f.root, 'assistant'))).sort(), Object.keys(f.files).sort());
  });
}

test('Host lookup failure or invalid response fails launch closed before provider resolution', async t => {
  const f = await fixture(t, 'controller.json');
  const failure = Error('Host identity database unavailable');
  f.fail(failure);
  for (const id of ['ordinary', 'assistant']) {
    await assert.rejects(f.controller.isAssistantSession(id), error => error === failure);
    await assert.rejects(f.launch(id), error => error === failure);
  }
  f.fail(undefined);
  for (const value of [{}, { isAssistant: 'false' }, { isAssistant: null }]) {
    f.respond(value);
    await assert.rejects(f.launch('assistant'), /invalid assistant identity/);
  }
  assert.ok(f.calls.every(([method]) => method === 'session.assistant.is'));
});


test('background preference review resolves only the original model without launching a session', async t => {
  const f = await fixture(t, 'tasks.json');
  const config = await f.resolveProfileProvider('fixture', 'model');
  assert.equal(config.id, 'fixture');
  assert.equal(config.modelId, 'model');
  assert.equal(await f.resolveProfileProvider('missing', 'model'), null);
  assert.equal(await f.resolveProfileProvider('fixture', 'removed'), null);
  assert.ok(f.calls.every(([method]) => method === 'providers.list'));
});
