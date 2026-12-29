import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import ts from 'typescript';

function load(file, require = () => { throw Error('unexpected import'); }) {
  const code = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function('exports', 'require', code)(exports, require);
  return exports;
}
const {BrowserAutomationController, parseBrowserAutomation} = load('../electron/main/browser-automation.ts');

function fixture() {
  const calls = [];
  let destroyed = false, handler = async () => ({});
  const wc = { isDestroyed: () => destroyed, debugger: { sendCommand: async (method, params) => {
    calls.push({method, params}); return handler(method, params);
  } } };
  const controller = new BrowserAutomationController();
  const driver = { command: wc.debugger.sendCommand, attached: () => !destroyed, capabilities: () => ({inputMode:'synthetic-background',pointer:false,keyboard:false,syntheticClick:true}),
    send: (wc, method, params) => wc.debugger.sendCommand(method, params), hover: () => { throw Error('unsupported'); } };
  return {calls, controller, run: input => controller.run(wc, parseBrowserAutomation(input), driver),
    handle: fn => {handler=fn;}, destroy: () => {destroyed=true;} };
}

test('automation boundary validates untrusted dimensions, keys, waits and booleans', () => {
  for (const input of [null, {}, {action:'press',key:'__proto__'}, {action:'press',key:'Tab',shift:'yes'},
    {action:'wait'}, {action:'wait',text:'x',timeoutMs:15001}, {action:'wait',text:'x',state:'hidden'},
    {action:'viewport',width:-1,height:844}, {action:'viewport',width:390,height:844,mobile:'false'},
    {action:'viewport',width:390,height:844,deviceScaleFactor:Infinity}, {action:'viewport',width:390}]) {
    assert.throws(() => parseBrowserAutomation(input), {code:'INVALID_ARGUMENT'});
  }
  assert.equal(parseBrowserAutomation({action:'viewport',width:390,height:844,mobile:true}).touch,true);
});

test('viewport change is owned, reversible and leaves raw CDP permissions unchanged', async () => {
  const a=fixture(), b=fixture();
  await a.run({action:'viewport',width:390,height:844,mobile:true,deviceScaleFactor:3});
  assert.equal((await a.run({action:'capabilities'})).viewport.width,390);
  assert.equal((await b.run({action:'capabilities'})).viewport,null);
  assert.equal(b.calls.length,0);
  assert.equal(a.calls[0].method,'Emulation.setDeviceMetricsOverride');
  assert.equal(a.calls[1].params.enabled,true);
  await a.run({action:'viewport',reset:true});
  assert.equal(a.calls[2].method,'Emulation.clearDeviceMetricsOverride');
  assert.equal(a.calls[3].params.enabled,false);
  assert.equal((await a.run({action:'capabilities'})).viewport,null);
});

test('partial viewport failure restores the prior configuration', async () => {
  const f=fixture();
  await f.run({action:'viewport',width:390,height:844});
  let fail=true;
  f.handle(async method => {if(method==='Emulation.setTouchEmulationEnabled' && fail){fail=false;throw Error('fixture failure');}return {};});
  await assert.rejects(f.run({action:'viewport',width:800,height:600,touch:true}),/fixture failure/);
  assert.equal((await f.run({action:'capabilities'})).viewport.width,390);
  assert.equal(f.calls.at(-2).params.width,390);
  assert.equal(f.calls.at(-1).params.enabled,false);
});

test('condition waits return evidence, time out, and fail on invalid selectors', async () => {
  const f=fixture();
  f.handle(async () => ({result:{value:{matched:true,url:'https://fixture.test/',readyState:'complete'}}}));
  assert.equal((await f.run({action:'wait',text:'done',timeoutMs:0})).matched,true);
  f.handle(async () => ({result:{value:{matched:false}}}));
  await assert.rejects(f.run({action:'wait',text:'missing',timeoutMs:0}),{code:'WAIT_TIMEOUT'});
  f.handle(async () => ({exceptionDetails:{text:'SyntaxError: selector'}}));
  await assert.rejects(f.run({action:'wait',selector:'['}),{code:'WAIT_FAILED'});
});

test('concurrent viewport updates reject and failed rollback remains observable for cleanup', async () => {
  const f=fixture();let release;
  f.handle(method=>method==='Emulation.setDeviceMetricsOverride'?new Promise(resolve=>{release=resolve;}):Promise.resolve({}));
  const changing=f.run({action:'viewport',width:390,height:844});
  await assert.rejects(f.run({action:'viewport',reset:true}),{code:'BUSY'});
  release({});await changing;
  f.handle(async()=>{throw Error('protocol failure');});
  await assert.rejects(f.run({action:'viewport',reset:true}),{code:'VIEWPORT_FAILED'});
  assert.equal((await f.run({action:'capabilities'})).viewportKnown,false);
  assert.equal(f.controller.hasViewport(),true);
});

test('detaching or closing a target cancels a pending condition read', async () => {
  for(const close of [false,true]) {
    const f=fixture(); let release;
    f.handle(() => new Promise(resolve => {release=resolve;}));
    const waiting=f.run({action:'wait',text:'done'});
    if(close)f.destroy();else f.controller.reset();
    release({result:{value:{matched:true}}});
    await assert.rejects(waiting,{code:'UNAVAILABLE'});
  }
});

test('press sends one paired key action without retrying side effects', async () => {
  const f=fixture();
  await f.run({action:'press',key:'Tab',shift:true});
  assert.deepEqual(f.calls.map(c=>[c.params.type,c.params.key,c.params.modifiers]),[['rawKeyDown','Tab',8],['keyUp','Tab',8]]);
});

test('press validates the entire chord before dispatch and bounds repetition',async()=>{
  const f=fixture();
  for(const options of [{repeat:0},{repeat:33},{alt:1},{meta:"yes"},{ctrl:null},{key:"Ctrl+S"}]){
    await assert.rejects(async()=>f.run({action:'press',key:'s',...options}),{code:'INVALID_ARGUMENT'});
  }
  assert.equal(f.calls.length,0);
  await f.run({action:'press',key:'s',ctrl:true,shift:true,repeat:2});
  assert.deepEqual(f.calls.map(c=>[c.params.type,c.params.modifiers,c.params.code,c.params.text]),
    Array(2).fill([['rawKeyDown',10,'KeyS',undefined],['keyUp',10,'KeyS',undefined]]).flat());
  await f.run({action:'press',key:'PageDown',alt:true,meta:true});
  assert.equal(f.calls.at(-1).params.modifiers,5);
});

test('stopping a repeated press ends the current pair without another keydown', async () => {
  const calls=[];
  const wc={isDestroyed:()=>false};
  const controller=new BrowserAutomationController();
  const driver={attached:()=>true, beforePress:()=>{if(calls.length)throw Error('stopped');},
    send:async(_wc,_method,params)=>calls.push(params.type)};
  await assert.rejects(controller.run(wc,parseBrowserAutomation({action:'press',key:'a',repeat:3}),driver),/stopped/);
  assert.deepEqual(calls,['keyDown','keyUp']);
});

async function pluginFixture() {
  const source=readFileSync(new URL('../resources/plugins/pi.browser/main.js',import.meta.url),'utf8').replaceAll('export async function','async function');
  let tool, clicks=0, waitError;
  const pi={agent:{registerTool:async value=>{tool=value;}},browser:{
    getState:async()=>({title:'Fixture',url:'https://fixture.test/'}),
    click:async()=>{clicks++;return {label:'button Submit'};},
    snapshot:async()=>({tree:'updated tree',capabilities:{keyboard:false}}),
    automation:async input=>{if(waitError)throw waitError;return {matched:true,action:input.action};},
  }};
  await new Function('pi',source+';return onLoad();')(pi);
  return {tool, clicks:()=>clicks, failWait:()=>{waitError=Error('condition timed out');}};
}
test('Browser tool verifies click in one call and does not repeat it on wait failure', async () => {
  const f=await pluginFixture();
  const result=await f.tool.execute({action:'click',uid:'e1',waitFor:{text:'Done'}});
  assert.equal(result.verification.matched,true);assert.equal(result.tree,'updated tree');
  f.failWait();
  const failed=await f.tool.execute({action:'click',uid:'e2',waitFor:{text:'Done'}});
  assert.equal(failed.ok,false);assert.equal(failed.actionDispatched,true);assert.equal(f.clicks(),2);
  assert.match(failed.recovery,/Inspect/);assert.equal(failed.tree,'updated tree');
});

test('mouse gestures require finite viewport coordinates and bounded deltas and steps', () => {
  const point = {action: 'mouse', gesture: 'move', x: 0, y: 12};
  assert.deepEqual(parseBrowserAutomation(point), point);
  for (const invalid of [{x: -1}, {x: NaN}, {y: Infinity}, {x: '1'}, {gesture: 'down'},
    {gesture: 'scroll', deltaY: 0}, {gesture: 'scroll', deltaY: -10001},
    {gesture: 'drag', toX: 2}, {gesture: 'drag', toX: 1, toY: 2, steps: 33}]) {
    assert.throws(() => parseBrowserAutomation({...point, ...invalid}), {code: 'INVALID_ARGUMENT'});
  }
});
