import { fork } from "node:child_process";
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { PluginRuntime } = await import('../electron/main/plugin-runtime.ts');
const { createPluginModelContext } = await import('../electron/main/runtime/plugin-model-context.ts');
const { invalidatePluginSessionScope } = await import('../electron/main/plugin-session-access.ts');
const dir = mkdtempSync(join(tmpdir(), 'plugin-model-context-'));
const request = { sessionId: 'session', turnId: 'first', modelKey: 'provider/model' };
function fixture(providers) {
  let active = 'first', project = '/project', allowed = true;
  const collector = createPluginModelContext({
    isDispatchable: (s, t) => s === 'session' && t === active,
    projectFor: s => s === 'session' ? project : undefined,
    inProject: () => allowed, providers: () => providers,
  });
  return { collector, turn(t) { active = t; }, scope(v) { allowed = v; }, project(v) { project = v; } };
}
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('freezes once across concurrent requests, retries and model changes, but never revives revoked entries', async () => {
  let reads = 0, eligible = true;
  const f = fixture([{ pluginId: 'local.context', eligible: () => eligible, read: async input => {
    reads++; assert.deepEqual(input, request); return 'remember';
  } }]);
  try {
    const results = await Promise.all([f.collector.read(request), f.collector.read(request)]);
    assert.deepEqual(results[0], { contributions: [{ pluginId: 'local.context', text: 'remember' }], hasProviders: true });
    assert.deepEqual(results[0], results[1]);
    await f.collector.read({ ...request, modelKey: 'other/model' }); assert.equal(reads, 1);
    eligible = false; assert.deepEqual((await f.collector.read(request)).contributions, []);
    eligible = true; assert.deepEqual((await f.collector.read(request)).contributions, []);
    f.collector.end('session', 'old'); assert.deepEqual((await f.collector.read(request)).contributions, []);
    f.turn('second'); f.collector.end('session', 'first');
    await f.collector.read({ ...request, turnId: 'second' }); assert.equal(reads, 2);
  } finally { f.collector.dispose(); }
});

test('bounds provider count and UTF-8 output; freezes empty, invalid and failed results', async () => {
  let calls = 0;
  const values = ['ok', '雪'.repeat(1366), '', undefined, ' '.repeat(2), 'fine', 'last', 'eighth', 'never'];
  const f = fixture(values.map((value, i) => ({ pluginId: 'local.p' + i, eligible: () => true,
    read: async () => { calls++; if (i === 3) throw new Error('private'); return value; } })));
  try {
    const result = await f.collector.read(request);
    assert.deepEqual(result.contributions.map(x => x.text), ['ok', 'fine', 'last', 'eighth']);
    assert.equal(calls, 8); await f.collector.read(request); assert.equal(calls, 8);
  } finally { f.collector.dispose(); }
});

test('deadline aborts uncooperative providers and ignores late answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolve, signal;
  const f = fixture([{ pluginId: 'local.slow', eligible: () => true,
    read: async (_, s) => { signal = s; return new Promise(r => { resolve = r; }); } }]);
  try {
    const pending = f.collector.read(request); await Promise.resolve();
    t.mock.timers.tick(250);
    assert.deepEqual((await pending).contributions, []); assert.equal(signal.aborted, true);
    resolve('late'); assert.deepEqual((await f.collector.read(request)).contributions, []);
  } finally { f.collector.dispose(); t.mock.timers.reset(); }
});

test('turn cancellation, project changes and invalid session parameters fail closed', async () => {
  let resolve, signal, calls = 0;
  const f = fixture([{ pluginId: 'local.slow', eligible: () => true,
    read: async (_, s) => { calls++; signal = s; return new Promise(r => { resolve = r; }); } }]);
  try {
    for (const params of [{...request, sessionId:'other'}, {...request,turnId:'old'}, {...request,projectPath:'/secret'}, {...request,sessionId:'native-pi:1'}])
      assert.deepEqual((await f.collector.read(params)).contributions, []);
    assert.equal(calls, 0);
    const pending = f.collector.read(request); await Promise.resolve();
    f.collector.end('session', 'first'); assert.deepEqual((await pending).contributions, []);
    assert.equal(signal.aborted, true); resolve('late');
    assert.deepEqual((await f.collector.read(request)).contributions, []);
    assert.equal(calls, 1, 'an ended turn cannot reopen before activeTurns is cleared');
    f.turn('second');
    const next = f.collector.read({...request, turnId:'second'}); await Promise.resolve(); f.project('/other'); resolve('moved');
    assert.deepEqual((await next).contributions, []);
  } finally { f.collector.dispose(); }
});

for (const mode of ['sync', 'async']) test(`${mode} process plugins receive identifiers only and scope/reload permanently remove a frozen contribution`, async t => {
  const root = join(dir, `plugin-${mode}`); mkdirSync(root);
  writeFileSync(join(root,'main.js'), `exports.onModelContext = ${mode === 'async' ? 'async ' : ''}(input, {signal}) => {
    if (Object.keys(input).sort().join(',') !== 'modelKey,sessionId,turnId' || !signal) throw Error('bad metadata');
    return {text:'process context'};
  };`);
  const runtime = new PluginRuntime({ hostEntry: join(process.cwd(), 'electron/main/plugin-host-process.mjs'),
    spawnProcess: ({entry}) => {
      const child = fork(entry, [], {stdio:['ignore','pipe','pipe','ipc']});
      return {postMessage: message => child.connected && child.send(message), onMessage: fn => child.on('message',fn),
        onExit: fn => child.on('exit', code => fn(code)), kill:()=>child.kill(),
        onStderr:fn=>child.stderr?.on('data', chunk=>fn(String(chunk)))};
    } });
  t.after(() => runtime.unload('local.model-context'));
  const manifest = { schemaVersion:1, id:'local.model-context', name:'Context', version:'1.0.0', main:'main.js',
    permissions:['agent.modelContext'], contributes:{modelContext:true} };
  writeFileSync(join(root,'manifest.json'), JSON.stringify(manifest));
  await runtime.loadFromPath(root, []);
  assert.deepEqual(runtime.modelContextProviders(() => true), []);
  await runtime.loadFromPath(root, ['agent.modelContext']);
  const collector = createPluginModelContext({isDispatchable:(s,t)=>s==='session' && t==='first',
    projectFor:()=>'/project', inProject:()=>true, providers:scope=>runtime.modelContextProviders(scope)});
  t.after(()=>collector.dispose());
  const result = await collector.read(request);
  assert.deepEqual(result.contributions, [{pluginId:manifest.id,text:'process context'}]);
  invalidatePluginSessionScope(runtime.getLoaded(manifest.id));
  assert.deepEqual((await collector.read(request)).contributions, []);
  await runtime.loadFromPath(root, ['agent.modelContext']);
  assert.deepEqual((await collector.read(request)).contributions, []);
});
