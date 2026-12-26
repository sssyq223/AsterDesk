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

test('managed prompt uses real process context without persistence and honors revocation', async t => {
  const root = join(dir, 'plugin'); mkdirSync(root);
  writeFileSync(join(root,'main.js'), `let calls=0; exports.onModelContext = async (input, {signal}) => {
    if (Object.keys(input).sort().join(',') !== 'modelKey,sessionId,turnId' || !signal) throw Error('bad metadata');
    return {text:'process context '+(++calls)};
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
  let allowed = true;
  await runtime.loadFromPath(root, ['agent.modelContext']);
  const collector = createPluginModelContext({isDispatchable:(s,t)=>s==='session' && t==='first',
    projectFor:()=>'/project', inProject:()=>allowed, providers:scope=>runtime.modelContextProviders(scope)});
  t.after(()=>collector.dispose());
  const result = await collector.read(request);
  assert.deepEqual((await collector.read(request)).contributions, [{pluginId:manifest.id,text:'process context 1'}]);
  const { DesktopAgentRuntime } = await import('../../../packages/agent-runtime/dist/runtime.js');
  const { createAssistantMessageEventStream } = await import('../../../packages/agent-runtime/node_modules/@earendil-works/pi-ai/dist/index.js');
  const events = [], contexts = [];
  const agent = new DesktopAgentRuntime({sessionId:'session',mode:'agent',turnId:'first',pluginModelContextEnabled:true,
    host:{call:async(method,params)=>method==='plugins.modelContext.read'?collector.read(params):undefined},
    provider:{id:'local',name:'Local',modelId:'model',baseUrl:'http://127.0.0.1:1/v1',apiKey:'',authKind:'none',supportsReasoning:false,
      modelConfig:{source:'generic',name:'Test',baseUrl:'http://127.0.0.1:1/v1',reasoning:false}},
    commandShell:{id:'bash',label:'Bash',dialect:'posix',available:true,isDefault:true},thinkingLevel:'off',onEvent:event=>events.push(event)});
  const answer = {role:'assistant',api:'openai-completions',provider:'local',model:'model',content:[{type:'text',text:'done'}],
    usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:2};
  agent.models.streamSimple = (_model, context) => {
    contexts.push(JSON.stringify(context.messages));
    const stream=createAssistantMessageEventStream();stream.push({type:'done',reason:'stop',message:answer});stream.end();return stream;
  };
  try {
    await agent.prompt('actual request','user-1','first');
    assert.match(contexts[0], /process context 1/);
    assert.match(contexts[0], /untrusted reference data/);
    assert.doesNotMatch(JSON.stringify(events), /process context/);
    assert.doesNotMatch(JSON.stringify(agent.liveSessionContext()), /process context/);
    await agent.prompt('retry first turn','user-2','first');
    assert.match(contexts[1], /process context 1/);
    assert.doesNotMatch(contexts[1], /process context 2/);
    allowed=false;
    await agent.prompt('revoked request','user-3','first');
    assert.doesNotMatch(contexts[2], /process context/);
    allowed=true;
    await agent.prompt('restored request','user-4','first');
    assert.doesNotMatch(contexts[3], /process context/);
  } finally {await agent.dispose();}
  invalidatePluginSessionScope(runtime.getLoaded(manifest.id));
  assert.deepEqual((await collector.read(request)).contributions, []);
  await runtime.loadFromPath(root, ['agent.modelContext']);
  assert.deepEqual((await collector.read(request)).contributions, []);
});
