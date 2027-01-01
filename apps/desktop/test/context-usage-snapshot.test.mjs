import assert from 'node:assert/strict';
import { register, createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, 'helpers/ts-import-hooks.mjs')));
const { contextSnapshotIdentity: identity, readContextEstimate: read, writeContextEstimate: write } = await import('../src/lib/context-usage-snapshot.ts');
const { latestTurnContextInspector: inspect } = await import('../src/lib/latest-turn-context.ts');
const { usageFromPi } = await import('../../../packages/agent-runtime/src/agent-messages.ts');
const session = { id:'a', updatedAt:'updated-1', messageCount:300, providerId:'p',modelId:'m',thinkingLevel:'high' };
const tail = {id:'last',role:'assistant',content:'private text',status:'complete',createdAt:'date',providerId:'p',modelId:'m',usage:{inputTokens:180215,outputTokens:0,totalTokens:180215}};
const mark = {id:'cp30',generation:30,throughMessageId:'old',summaryTokens:4000};
const status = {sessionId:'a',isRunning:false,modelId:'m',contextTokens:259431,contextWindow:312000,contextGeneration:30};
const key=()=>identity(session,[tail],mark,312000);
function store(){ let raw=null;return {getItem:()=>raw,setItem:(_,s)=>{raw=s},raw:()=>raw}; }

test('restart restores confirmed display, never the 180215 historical request peak',()=>{
 const s=store(); assert.equal(inspect([tail],{},[]).contextTokens,undefined);
 write(key(),{...status,contextUsageState:'actual',contextDisplayTokens:259431},s);const restored=read(key(),s);
 assert.equal(inspect([tail],{},[],[mark],restored).contextTokens,259431);
 assert.equal(inspect([tail],{},[],[mark],restored).contextWindow,312000);
 assert.equal(restored.isRunning,false); assert.ok(!s.raw().includes('private text'));
 assert.equal(read({...key(),sessionId:'b'},s),undefined);
});
test('pagination and delegate rows cannot alter the snapshot identity',()=>{
 assert.deepEqual(identity(session,[{id:'older',role:'user'},tail],mark,312000),key());
 assert.deepEqual(identity(session,[tail,{id:'child',role:'assistant',parentToolCallId:'tool'}],mark,312000),key());
});
test('new history, edit/revision, model, window and checkpoint invalidate restored estimates',()=>{
 const s=store();write(key(),status,s);
 const variants=[identity({...session,updatedAt:'edit'},[tail],mark,312000),identity({...session,messageCount:301},[tail],mark,312000),identity({...session,modelId:'other'},[tail],mark,312000),identity({...session,providerId:'other'},[tail],mark,312000),identity({...session,thinkingLevel:'low'},[tail],mark,312000),identity(session,[{...tail,id:'revision'}],mark,312000),identity(session,[tail],{...mark,id:'cp31',generation:31},312000),identity(session,[tail],mark,256000)];
 for(const k of variants) assert.equal(read(k,s),undefined);
});
test('unfinished/optimistic tails and missing metadata have no cache identity',()=>{
 assert.equal(identity(session,[{...tail,status:'streaming'}],mark,312000),undefined);
 assert.equal(identity(session,[{...tail,role:'user',queuedTurnStarting:true}],mark,312000),undefined);
 assert.equal(identity(session,[{...tail,role:'user'}],mark,312000),undefined);
 assert.equal(identity(undefined,[tail],mark,312000),undefined);
 assert.equal(identity({...session,modelId:undefined},[tail],mark,312000),undefined);
 assert.equal(identity({...session,providerId:undefined},[tail],mark,312000),undefined);
});
test('running, pending checkpoint, wrong session/model and invalid estimates are not persisted',()=>{
 for(const delta of [{isRunning:true},{currentTurnId:'turn'},{contextGeneration:29},{contextGeneration:31},{sessionId:'b'},{modelId:'other'},{contextTokens:NaN},{contextTokens:-1},{contextTokens:Infinity},{contextWindow:0}]){
  const s=store();write(key(),{...status,...delta},s);assert.equal(read(key(),s),undefined,JSON.stringify(delta));
 }
});
test('no-storage, denied storage and damaged entries never break display',()=>{
 const denied={getItem(){throw Error('denied')},setItem(){throw Error('denied')}};
 assert.doesNotThrow(()=>write(key(),status,denied));assert.equal(read(key(),denied),undefined);
 const s=store();s.setItem('', '{broken');assert.equal(read(key(),s),undefined);write(key(),status,s);assert.equal(read(key(),s).contextTokens,259431);
});
test('snapshot cache has a bounded size and preserves zero as a known estimate',()=>{
 const s=store();for(let i=0;i<100;i++)write({...key(),sessionId:`s${i}`},{...status,sessionId:`s${i}`},s);
 assert.equal(Object.keys(JSON.parse(s.raw())).length,64);
 const z=store();write(key(),{...status,contextTokens:0},z);assert.equal(read(key(),z).contextTokens,0);
});

const require=createRequire(import.meta.url);
const component=readFileSync(new URL('../src/components/ContextUsageInspector.tsx',import.meta.url),'utf8');
const usage=await import('../src/lib/context-usage.ts');
function render(tokens,display='used',requestUsage=tail.usage,opened=false,options={}){
 const exports={};const js=ts.transpileModule(component,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 new Function('require','exports','document',js)((name)=>{
  if(name==='react-dom')return {createPortal:node=>node};
  if(name==='react/jsx-runtime')return require(name);
  if(name==='react')return {useId:()=>'',useRef:()=>({current:null}),useState:(v)=>[v===false?opened:v,()=>{}],useCallback:f=>f,useEffect:()=>{},useLayoutEffect:()=>{}};
  if(name==='react-i18next')return {useTranslation:()=>({t:options.t??((key)=>key==='chat.usageThroughputUnavailable'?'—':key)})};
  if(name==='../stores/app-store')return {useAppStore:f=>f({activeSessionId:options.sessionId??'a',sessionCompactions:{},settings:{contextUsageDisplay:display}})};
  if(name==='../lib/context-usage')return usage;
  if(name==='@asterdesk/shared')return {formatCompactTokenCount:n=>String(n)};
  if(name==='./ui')return {TooltipButton:'button'};
  return {};
 },exports,{body:{}});
 const shell=exports.ContextUsageInspector({usage:requestUsage??undefined,turnUsage:requestUsage??undefined,turnCacheRate:options.turnCacheRate,contextTokens:tokens,contextUsageState:options.contextUsageState,contextImageCount:options.contextImageCount,contextWindow:312000,tools:[]});
 return shell.type(shell.props);
}
function nodes(root){return root&&typeof root==='object'?[root,...[].concat(root.props?.children??[]).flatMap(nodes)]:[];}

test('the open inspector distinguishes the last request from the weighted user turn', () => {
 const usage = (inputTokens, cacheReadTokens) => ({inputTokens,cacheReadTokens,outputTokens:1,totalTokens:inputTokens+cacheReadTokens+1});
 const messages = [
  {id:'user',role:'user',content:'work',createdAt:'2026-12-31T00:00:00Z'},
  {id:'cold',role:'assistant',content:'working',createdAt:'2026-12-31T00:00:01Z',usage:usage(90000,10000)},
  {id:'warm',role:'assistant',content:'done',createdAt:'2026-12-31T00:00:02Z',usage:usage(1000,99000)},
 ];
 const marks = [{id:'cp',generation:1,throughMessageId:'cold'}];
 const view = inspect(messages,{},[],marks,{isRunning:false,contextWindow:312000,contextTokens:60000});
 const all = nodes(render(view.contextTokens,'used',view.usage,true,{turnCacheRate:view.turnCacheRate}));
 const rows = all.filter(n=>n.props?.className?.split(' ').includes('context-inspector-summary-row'));
 const text = node => typeof node==='string'||typeof node==='number'?String(node):[].concat(node?.props?.children??[]).map(text).join('');
 const providerIndex = rows.findIndex(row=>text(row).includes('chat.usageProviderUsage'));
 const cacheRow = rows[providerIndex+1];
 assert.match(text(cacheRow),/chat.usageCacheRate/);
 assert.match(text(cacheRow),/chat.usageCacheCurrentRequest\s*99%/);
 assert.match(text(cacheRow),/chat.usageCacheTurn\s*55%/);
 assert.doesNotMatch(text(rows[providerIndex]),/usageCacheRate/);
 assert.equal(all.find(n=>n.props?.className==='context-inspector-ring-value').props.children,'19%');

 const unavailable = nodes(render(60000,'used',null,true));
 const unknownRow = unavailable.find(n=>n.props?.className?.split(' ').includes('context-inspector-cache'));
 assert.ok(unknownRow);
 assert.equal(text(unknownRow).match(/—/g)?.length,2);
});
test('a cold provider request remains in the visible turn cache total after warm tool requests and reload', () => {
 const messages = [{ id: 'user', role: 'user', content: 'Check the fixture', createdAt: '2027-01-01T00:00:00Z' }];
 const request = (id, input, cacheRead) => ({
  id, role: 'assistant', content: 'Fixture response', status: 'complete', createdAt: '2027-01-01T00:00:01Z',
  usage: usageFromPi({ input, output: 40, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead + 40,
   cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
 });
 const cacheText = (rows, marks = []) => {
  const view = inspect(rows, {}, [], marks);
  const all = nodes(render(60000, 'used', view.usage, true, { turnCacheRate: view.turnCacheRate }));
  const cacheRow = all.find(n => n.props?.className?.split(' ').includes('context-inspector-cache'));
  return nodes(cacheRow).flatMap(n => [].concat(n.props?.children ?? []).filter(v => typeof v === 'string')).join(' ');
 };
 messages.push(request('cold', 100_000, 0));
 assert.match(cacheText(messages), /chat.usageCacheCurrentRequest\s*0%/);
 assert.match(cacheText(messages), /chat.usageCacheTurn\s*0%/);
 messages.push({ id: 'tool', role: 'tool', content: 'Fixture result', toolName: 'Read' });
 messages.push(request('warm', 0, 100_000));
 const marks = [{ id: 'checkpoint', throughMessageId: 'cold', generation: 1 }];
 assert.match(cacheText(messages, marks), /chat.usageCacheCurrentRequest\s*100%/);
 assert.match(cacheText(messages, marks), /chat.usageCacheTurn\s*50%/);
 assert.equal(cacheText(JSON.parse(JSON.stringify(messages)), marks), cacheText(messages, marks));
 // Older rows with discarded counters remain unknown; totals cannot recover
 // whether the provider reported a cache value in the first place.
 const legacy = structuredClone(messages);
 delete legacy[1].usage.cacheReadTokens;
 assert.match(cacheText(legacy, marks), /chat.usageCacheTurn\s*—/);
});

test('unknown occupancy renders no entry so a new conversation shows no empty ring',()=>{
 for(const mode of ['used','remaining']){
  assert.equal(render(undefined,mode),null);
 }
 const known=nodes(render(259431)).find(n=>n.props?.className==='context-inspector-ring-value');assert.equal(known.props.children,'83%');
});

test('the context window row states tokens only, without repeating the percent', () => {
 // The card header already reports the occupancy percentage, so a trailing
 // percent in the token row said the same thing twice on one surface.
 const row = nodes(render(259431, 'used', tail.usage, true)).find(
  (n) => n.props?.className === 'context-inspector-window',
 );
 assert.ok(row, 'the context window row renders');
 const children = [].concat(row.props.children ?? []).filter(Boolean);
 assert.equal(children.length, 2, 'the row is a label plus one token value');
 assert.doesNotMatch(String(children), /context-inspector-window-percent/);
 assert.doesNotMatch(component, /context-inspector-window-percent/);
});

const snapshotExports = await import('../src/lib/context-usage-snapshot.ts');

// Execute the real hook with dependency-aware effects and deterministic async ports.
// The API double deliberately has no send/start/Agent-creation methods.
function hookHarness() {
 const source=readFileSync(new URL('../src/hooks/useContextUsageSnapshot.ts',import.meta.url),'utf8');
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const slots=[],effects=[],requests=[],timers=new Map(),hostListeners=new Set(),storage=store();
 const window=new EventTarget(),document=new EventTarget(); document.visibilityState='visible';
 let cursor=0,timerId=0,args=[session,[tail],mark,312000,undefined],value;
 const same=(a,b)=>a&&b&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
 const react={
  useState(initial){const i=cursor++;slots[i]??={value:initial};return [slots[i].value,v=>{slots[i].value=typeof v==='function'?v(slots[i].value):v}];},
  useRef(initial){const i=cursor++;return slots[i]??(slots[i]={current:initial});},
  useMemo(f,deps){const i=cursor++;if(!same(slots[i]?.deps,deps))slots[i]={value:f(),deps};return slots[i].value;},
  useEffect(f,deps){const i=cursor++;if(!same(slots[i]?.deps,deps)){effects.push(()=>{slots[i]?.cleanup?.();slots[i]={deps,cleanup:f()};});}},
 };
 const exports={};
 new Function('require','exports','window','document','setTimeout','clearTimeout',js)(name=>{
  if(name==='react')return react;
  if(name==='../lib/api')return {api:{
   getStatus:id=>new Promise((resolve,reject)=>requests.push({id,resolve,reject})),
   onHostStatus:f=>{hostListeners.add(f);return ()=>hostListeners.delete(f);},
  }};
  if(name==='../lib/context-usage-snapshot')return {...snapshotExports,readContextEstimate:k=>read(k,storage),writeContextEstimate:(k,v)=>write(k,v,storage)};
  throw Error(name);
 },exports,window,document,(f,delay)=>{timers.set(++timerId,{f,delay});return timerId;},id=>timers.delete(id));
 const render=(next=args)=>{args=next;cursor=0;value=exports.useContextUsageSnapshot(...args);effects.splice(0).forEach(f=>f());return value;};
 const flush=async()=>{for(let i=0;i<5;i++)await Promise.resolve();return render();};
 return {render,flush,requests,timers,storage,window,document,
  host:event=>hostListeners.forEach(f=>f(event)),
  tick:async()=>{const [id,timer]=timers.entries().next().value??[];assert.ok(timer,'retry scheduled');timers.delete(id);timer.f();await flush();return timer.delay;},
  dispose:()=>slots.forEach(s=>s?.cleanup?.()),
 };
}

test('cold hook actively loads without runtime/cache/send and stops after success',async()=>{
 const h=hookHarness();assert.equal(h.render(),undefined);assert.equal(h.requests.length,1);
 h.requests[0].resolve({status});assert.equal((await h.flush()).contextTokens,259431);
 h.window.dispatchEvent(new Event('focus'));h.host({ok:true,component:'sidecar'});
 assert.equal(h.requests.length,1);assert.equal(h.timers.size,0);h.dispose();
});

test('bounded retries include 400ms and backend readiness recovers after their entire window',async()=>{
 const h=hookHarness();h.render();
 h.requests[0].reject(Error('not ready'));await h.flush();
 assert.equal([...h.timers.values()][0].delay,400);
 let attempts=0;
 while(attempts++<4){await h.tick();h.requests.at(-1).resolve({status:{sessionId:'a',isRunning:false}});await h.flush();}
 assert.equal([...h.timers.values()][0].delay,30000,'fast burst backs off');
 const before=h.requests.length;
 // No prompt, navigation or model call: a late sidecar readiness push rearms loading.
 h.host({ok:true,component:'sidecar',restarted:true});assert.equal(h.requests.length,before+1);
 h.host({ok:true});assert.equal(h.requests.length,before+1,'one in-flight request');
 h.requests.at(-1).resolve({status});assert.equal((await h.flush()).contextTokens,259431);h.dispose();
});

test('unknown running/preparing frames cannot permanently suppress active status loading',async()=>{
 const h=hookHarness();
 h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:true,currentTurnId:'old-turn'}]);
 assert.equal(h.requests.length,1);
 h.requests[0].resolve({status});assert.equal((await h.flush()).contextTokens,259431);h.dispose();
});

test('switch/unmount cancels retries and old responses, including same-session new checkpoint',async()=>{
 const h=hookHarness();h.render();
 h.render([{...session,id:'b'},[tail],mark,312000,undefined]);
 h.requests[0].resolve({status});assert.equal(await h.flush(),undefined);
 h.requests[1].resolve({status:{...status,sessionId:'b'}});assert.equal((await h.flush()).contextTokens,259431);
 h.render([session,[tail],{...mark,id:'cp31',generation:31},312000,status]);
 assert.equal(h.render()?.contextTokens,undefined,'old live generation is not current');
 h.requests.at(-1).resolve({status});assert.equal((await h.flush())?.contextTokens,undefined,'old cold generation is rejected');
 assert.equal(h.timers.size,1);h.dispose();assert.equal(h.timers.size,0);
 const count=h.requests.length;h.host({ok:true});h.window.dispatchEvent(new Event('focus'));assert.equal(h.requests.length,count);
});

test('compaction invalidates an in-flight old estimate and publishes only the new generation',async()=>{
 const h=hookHarness();h.render();
 h.render([session,[tail],{...mark,id:'cp31',generation:31},312000,undefined]);
 h.requests[0].resolve({status});assert.equal(await h.flush(),undefined);
 const compacted={...status,contextGeneration:31,contextTokens:8000};
 h.requests[1].resolve({status:compacted});assert.equal((await h.flush()).contextTokens,8000);
 assert.equal(h.render().contextGeneration,31);assert.equal(h.timers.size,0);h.dispose();
});

test('settled estimates remain visible across a new turn while a fresh read starts',()=>{
 const h=hookHarness();
 h.render([session,[tail],mark,312000,status]);assert.equal(read(key(),h.storage).contextTokens,259431);
 assert.equal(h.render([session,[tail],mark,312000,{...status,isRunning:false,currentTurnId:undefined}]).contextTokens,259431);
 assert.equal(h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:false}]).contextTokens,259431);
 assert.equal(h.requests.length,1,'token-only fallback refreshes live image context');
 assert.equal(h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:true,currentTurnId:'new'}])?.contextTokens,259431);
 assert.equal(h.requests.length,2);h.dispose();
});

test('idle cache cannot rebind an old live frame after edits or a session switch',()=>{
 const h=hookHarness();h.render([session,[tail],mark,312000,status]);
 const changed={...session,updatedAt:'edited'};
 h.render([{...session,id:'b'},[tail],mark,312000,{...status,sessionId:'b'}]);
 assert.equal(h.render([changed,[tail],mark,312000,status]),undefined);
 assert.equal(h.requests.length,1,'changed identity actively re-reads instead of displaying the old frame');
 assert.equal(read(identity(changed,[tail],mark,312000),h.storage),undefined);
 h.render([changed,[tail],mark,312000,{...status,contextTokens:260000}]);
 assert.equal(read(identity(changed,[tail],mark,312000),h.storage).contextTokens,260000);h.dispose();
});

test('visibility/focus recovery is bounded and does not load inactive sessions',async()=>{
 const h=hookHarness();h.render();h.requests[0].reject(Error('offline'));await h.flush();
 h.document.visibilityState='hidden';h.document.dispatchEvent(new Event('visibilitychange'));
 assert.equal(h.timers.size,0);h.window.dispatchEvent(new Event('focus'));assert.equal(h.requests.length,1);
 h.document.visibilityState='visible';h.document.dispatchEvent(new Event('visibilitychange'));assert.equal(h.requests.length,2);
 h.requests[1].resolve({status});await h.flush();
 h.render([undefined,[],undefined,312000,undefined]);const before=h.requests.length;
 h.host({ok:true});h.window.dispatchEvent(new Event('focus'));assert.equal(h.requests.length,before);h.dispose();
});


test('wrong-session, invalid and unknown cold data stay unknown; authoritative zero stays valid',async()=>{
 for(const delta of [{sessionId:'other'},{contextTokens:undefined},{contextTokens:NaN},{contextTokens:-1},{contextWindow:0}]){
  const h=hookHarness();h.render();h.requests[0].resolve({status:{...status,...delta}});
  assert.equal((await h.flush())?.contextTokens,undefined);assert.equal(read(key(),h.storage),undefined);h.dispose();
 }
 const h=hookHarness();h.render();h.requests[0].resolve({status:{...status,contextTokens:0}});
 assert.equal((await h.flush()).contextTokens,0);h.dispose();
});

test('new live estimate supersedes an outstanding cold response and terminal state reuses it',async()=>{
 const h=hookHarness();h.render();
 const latest={...status,contextTokens:270000};h.render([session,[tail],mark,312000,latest]);
 h.requests[0].resolve({status});assert.equal((await h.flush()).contextTokens,270000);
 assert.equal(h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:false}]).contextTokens,270000);
 assert.equal(h.requests.length,2,'token-only fallback refreshes live image context');h.dispose();
});

for(const admitted of [false,true]) test(`live estimate retires an already completed cold snapshot (admitted=${admitted})`,async()=>{
 const h=hookHarness();
 const args=value=>[session,[tail],mark,312000,value,true,admitted];
 h.render(args(undefined));
 h.requests[0].resolve({status:{...status,contextImageCount:6}});
 const cold=await h.flush();
 assert.equal(cold.contextTokens,259431);assert.equal(cold.contextImageCount,6);
 const latest={...status,contextTokens:270000,contextImageCount:0};
 assert.equal(h.render(args(latest)).contextImageCount,0);
 const fallback=h.render(args({sessionId:'a',isRunning:false}));
 assert.equal(fallback?.contextTokens,270000,'completed cold data must not rewind live tokens');
 assert.equal(fallback?.contextImageCount,undefined,'display continuity must not revive old images');
 assert.equal(h.requests.length,2,'unknown live frame must refresh even after a completed cold read');
 h.requests[1].resolve({status:{...latest,contextTokens:271000,contextImageCount:1}});
 const refreshed=await h.flush();
 assert.equal(refreshed.contextTokens,271000);assert.equal(refreshed.contextImageCount,1);
 h.dispose();
});
test('live hydration retires pending-history cold data before it can overwrite the cache',async()=>{
 const h=hookHarness();h.render([session,[],undefined,312000,undefined,false]);
 h.requests[0].resolve({status:{...status,contextImageCount:6}});await h.flush();
 const latest={...status,contextTokens:270000,contextImageCount:0};
 h.render([session,[tail],mark,312000,latest,true]);
 assert.equal(read(key(),h.storage)?.contextTokens,270000,'entry adoption must not overwrite live cache');
 const fallback=h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:false},true]);
 assert.equal(fallback?.contextTokens,270000);
 assert.equal(fallback?.contextImageCount,undefined);
 assert.equal(h.requests.length,2);h.dispose();
});

test('foreground unknown estimate recovers after fast retries without any readiness event or prompt',async()=>{
 const h=hookHarness();h.render();
 h.requests[0].reject(Error('not ready'));await h.flush();
 for(const expected of [400,1200,3000,6000,30000,60000,60000]){
  assert.equal(await h.tick(),expected);
  h.requests.at(-1).resolve({status:{sessionId:'a',isRunning:false}});await h.flush();
 }
 assert.equal(h.timers.size,1);
 h.document.visibilityState='hidden';h.document.dispatchEvent(new Event('visibilitychange'));
 assert.equal(h.timers.size,0,'hidden windows do not repeatedly reconstruct');
 h.document.visibilityState='visible';h.document.dispatchEvent(new Event('visibilitychange'));
 h.requests.at(-1).resolve({status});assert.equal((await h.flush()).contextTokens,259431);
 assert.equal(h.timers.size,0,'successful estimates stop all retry timers');h.dispose();
 const quiet=hookHarness();quiet.render();
 quiet.requests[0].reject(Error('late ready'));await quiet.flush();
 for(let n=0;n<4;n++){await quiet.tick();quiet.requests.at(-1).resolve({status:{sessionId:'a',isRunning:false}});await quiet.flush();}
 assert.equal(await quiet.tick(),30000);
 quiet.requests.at(-1).resolve({status});assert.equal((await quiet.flush()).contextTokens,259431);
 assert.equal(quiet.timers.size,0);quiet.dispose();
});


test('send keeps the last status while refreshing, then adopts new runtime usage', async () => {
 const h=hookHarness();h.render();h.requests[0].resolve({status});await h.flush();
 const sent={id:'new-user',role:'user',createdAt:'2026-10-30T08:08:25.000Z',blocks:[]};
 const messages=[tail,sent];
 assert.equal(h.render([session,messages,mark,312000,undefined]).contextTokens,status.contextTokens);
 assert.equal(h.requests.length,2,'display fallback must not suppress the new read');
 const busy={sessionId:session.id,isRunning:true,currentTurnId:'new-turn'};
 assert.equal(h.render([session,messages,mark,312000,busy]).contextTokens,status.contextTokens);
 const fresh={...status,...busy,contextTokens:status.contextTokens+100};
 assert.equal(h.render([session,messages,mark,312000,fresh]).contextTokens,fresh.contextTokens);
});
for (const change of ['session','model','checkpoint','history']) test('send continuity rejects changed '+change,async()=>{
 const h=hookHarness();h.render();h.requests[0].resolve({status});await h.flush();
 const nextSession=change==='session'?{...session,id:'other'}:change==='model'?{...session,modelId:'other'}:session;
 const nextMark=change==='checkpoint'?{...mark,id:'new-checkpoint',generation:mark.generation+1}:mark;
 const messages=change==='history'?[{...tail,id:'replacement'}]:[tail];
 const busy={sessionId:nextSession.id,isRunning:true,currentTurnId:'turn'};
 assert.equal(h.render([nextSession,messages,nextMark,312000,busy])?.contextTokens,undefined);
});


test('entry estimate paints without request usage and never fabricates provider totals',()=>{
 const view=inspect([],{},[],[],status);
 assert.equal(view?.contextTokens,status.contextTokens);
 assert.equal(view?.contextWindow,status.contextWindow);
 assert.equal(view?.usage,undefined);assert.equal(view?.turnUsage,undefined);
 assert.equal(inspect([],{},[],[],{...status,contextTokens:NaN}),undefined);
 assert.equal(inspect([],{},[],[],{...status,contextWindow:0}),undefined);
});
test('entry query accepts an authoritative generation before history and survives hydration',async()=>{
 const h=hookHarness();
 assert.equal(h.render([session,[],undefined,312000,undefined,false]),undefined);
 h.requests[0].resolve({status});
 assert.equal((await h.flush())?.contextTokens,status.contextTokens);
 assert.equal(h.render([session,[tail],mark,312000,undefined,true])?.contextTokens,status.contextTokens);
 await h.flush();assert.equal(h.requests.length,1,'hydration must not discard the entry result');
 assert.equal(h.render([{...session,updatedAt:'edited'},[tail],mark,312000,undefined,true]),undefined);
 assert.equal(h.requests.length,2);h.dispose();
});
test('entry does not bind an early status to an incomplete transcript identity',()=>{
 const h=hookHarness();h.render([session,[],undefined,312000,status,false]);
 assert.equal(h.render([session,[tail],mark,312000,status,true])?.contextTokens,status.contextTokens);
 // A genuine subsequent edit still invalidates this exact status object.
 assert.equal(h.render([{...session,updatedAt:'edited'},[tail],mark,312000,status,true]),undefined);
 h.dispose();
});
for(const changed of ['checkpoint','session','model','provider','window','thinking']) test('entry result cannot cross '+changed,async()=>{
 const h=hookHarness();h.render([session,[],undefined,312000,undefined,false]);
 h.requests[0].resolve({status});assert.equal((await h.flush())?.contextTokens,status.contextTokens);
 const next={...session,...(changed==='session'?{id:'b'}:changed==='model'?{modelId:'m2'}:changed==='provider'?{providerId:'p2'}:changed==='thinking'?{thinkingLevel:'low'}:{})};
 const cp=changed==='checkpoint'?{...mark,id:'cp31',generation:31}:mark;
 assert.equal(h.render([next,[tail],cp,changed==='window'?128000:312000,undefined,true]),undefined);
 h.dispose();
});
test('entry pending response is cancelled by navigation and checkpoint publication',async()=>{
 const h=hookHarness();h.render([session,[],undefined,312000,undefined,false]);
 h.render([session,[tail],{...mark,generation:31},312000,undefined,true]);
 h.requests[0].resolve({status});assert.equal(await h.flush(),undefined);
 h.requests.at(-1).resolve({status:{...status,contextGeneration:31}});
 assert.equal((await h.flush())?.contextGeneration,31);h.dispose();
});
test('entry never reads the persisted cache against incomplete history or a wrong model response',async()=>{
 const h=hookHarness();write(key(),status,h.storage);
 assert.equal(h.render([session,[],undefined,312000,undefined,false]),undefined);
 h.requests[0].resolve({status:{...status,modelId:'wrong'}});assert.equal(await h.flush(),undefined);
 assert.equal(h.timers.size,1);h.dispose();
});


test('entry component shows occupancy without provider usage in both display modes',()=>{
 for(const [mode,expected] of [['used','83%'],['remaining','17%']]){
  const all=nodes(render(259431,mode,null,true));
  assert.equal(all.find(n=>n.props?.className==='context-inspector-ring-value').props.children,expected);
  const kpis=all.find(n=>n.props?.className==='context-inspector-kpis');
  assert.deepEqual(nodes(kpis).filter(n=>n.type==='strong').map(n=>n.props.children),['—','—']);
  const provider=all.find(n=>n.props?.className==='context-inspector-summary-values');
  assert.deepEqual(nodes(provider).filter(n=>n.type==='span'&&Array.isArray(n.props.children)).slice(1).map(n=>n.props.children.at(-1)),['—','—']);
 }
});
test('entry warm revalidation keeps the exact cache immediately available',()=>{
 const h=hookHarness();write(key(),status,h.storage);
 assert.equal(h.render([session,[tail],mark,312000,undefined,true])?.contextTokens,status.contextTokens);
 assert.equal(h.requests.length,1,'cached tokens paint immediately while image context is refreshed');h.dispose();
});
test('entry estimate is retired when navigating away before hydration',async()=>{
 const h=hookHarness();h.render([session,[],undefined,312000,undefined,false]);
 h.requests[0].resolve({status});await h.flush();
 h.render([{...session,id:'b'},[],undefined,312000,undefined,false]);
 assert.equal(h.render([session,[],undefined,312000,undefined,false]),undefined);
 assert.equal(await h.flush(),undefined);h.dispose();
});
test('entry result is adopted once and does not survive a same-metadata tail replacement',async()=>{
 const h=hookHarness();h.render([session,[],undefined,312000,undefined,false]);
 h.requests[0].resolve({status});await h.flush();
 h.render([session,[tail],mark,312000,undefined,true]);await h.flush();
 assert.equal(h.render([session,[{...tail,id:'replacement'}],mark,312000,undefined,true]),undefined);
 h.dispose();
});

const { optimisticUserMessage, upsertLiveSessionMessage } = await import('../src/lib/session-transcript.ts');
for (const source of ['cold', 'cache']) for (const admitted of [false, true]) test(`send placeholder retains ${source} estimate before status (admitted=${admitted})`,async()=>{
 const h=hookHarness();
 if(source==='cache')write(key(),status,h.storage);
 h.render();if(source==='cold'){h.requests[0].resolve({status});await h.flush();}
 const user=optimisticUserMessage('sent','prompt',[],'2026-10-30T08:08:25.000Z');
 const assistant={id:'stream',role:'assistant',status:'streaming',createdAt:'2026-10-30T08:08:26.000Z'};
 const sent=upsertLiveSessionMessage([tail],user),streaming=upsertLiveSessionMessage(sent,assistant);
 assert.equal(h.render([session,sent,mark,312000,undefined,true,false])?.contextTokens,status.contextTokens);
 const before=h.requests.length;
 assert.equal(h.render([session,streaming,mark,312000,undefined,true,admitted])?.contextTokens,status.contextTokens);
 assert.ok(h.requests.length>before,'carry does not suppress refresh');
 h.requests.at(-1).resolve({status:{...status,isRunning:true,contextTokens:270000}});
 assert.equal((await h.flush())?.contextTokens,270000);
 assert.equal(read(key(),h.storage)?.contextTokens,status.contextTokens,'running response is not persisted');h.dispose();
});
test('same-session admission protects metadata-first send without persisting idle-looking responses',async()=>{
 const h=hookHarness();h.render();h.requests[0].resolve({status});await h.flush();
 const changed={...session,updatedAt:'send',messageCount:301};
 assert.equal(h.render([changed,[tail],mark,312000,undefined,true,true])?.contextTokens,status.contextTokens);
 assert.equal(h.requests.length,2);
 h.requests.at(-1).resolve({status:{...status,contextTokens:270000}});
 assert.equal((await h.flush())?.contextTokens,270000);
 assert.equal(read(identity(changed,[tail],mark,312000),h.storage),undefined);h.dispose();
});
test('busy parent overlap permits history prepend/retirement and delegate reorder',async()=>{
 const h=hookHarness(),older={id:'older',role:'user'},delegate={id:'child',role:'assistant',parentToolCallId:'tool'};
 h.render([session,[older,delegate,tail],mark,312000,undefined,true,false,10]);h.requests[0].resolve({status});await h.flush();
 const changed={...session,updatedAt:'send'},user={id:'sent',role:'user'},assistant={id:'stream',role:'assistant',status:'streaming'};
 for(const [start,rows] of [[9,[{id:'page',role:'user'},older,tail,user,delegate,assistant]],[11,[tail,delegate,user,assistant]]]){
  assert.equal(h.render([changed,rows,mark,312000,undefined,true,true,start])?.contextTokens,status.contextTokens);
 }
 assert.ok(h.requests.length>1);h.dispose();
});
for(const mutation of ['no-overlap','tail-deletion','interior-insert','interior-delete','reorder']) test('admission rejects parent rewrite: '+mutation,async()=>{
 const h=hookHarness(),a={id:'a1',role:'user'},b={id:'a2',role:'assistant'};
 h.render([session,[a,b,tail],mark,312000,undefined]);h.requests[0].resolve({status});await h.flush();
 const rows=mutation==='no-overlap'?[{...tail,id:'replacement'}]:mutation==='tail-deletion'?[a,b]:mutation==='interior-insert'?[a,{id:'insert',role:'user'},b,tail]:mutation==='interior-delete'?[a,tail]:[b,a,tail];
 assert.equal(h.render([{...session,updatedAt:'send'},rows,mark,312000,undefined,true,true]),undefined);h.dispose();
});

for(const changed of ['session','provider','model','thinking','window','checkpoint','generation']) test('admission cannot carry across '+changed,async()=>{
 const h=hookHarness();h.render();h.requests[0].resolve({status});await h.flush();
 const next={...session,updatedAt:'send',...(changed==='session'?{id:'b'}:changed==='provider'?{providerId:'p2'}:changed==='model'?{modelId:'m2'}:changed==='thinking'?{thinkingLevel:'low'}:{})};
 const cp=changed==='checkpoint'?{...mark,id:'cp-other'}:changed==='generation'?{...mark,generation:31}:mark;
 assert.equal(h.render([next,[tail],cp,changed==='window'?128000:312000,undefined,true,true]),undefined);h.dispose();
});
test('idle metadata edit and another session running are not send admission',async()=>{
 const h=hookHarness();h.render();h.requests[0].resolve({status});await h.flush();
 assert.equal(h.render([{...session,updatedAt:'edit'},[tail],mark,312000,{sessionId:'other',isRunning:true},true,false]),undefined);h.dispose();
});
test('removing an appended parent tail invalidates even an admitted carry',async()=>{
 const h=hookHarness();h.render();h.requests[0].resolve({status});await h.flush();
 const user={id:'sent',role:'user'},assistant={id:'stream',role:'assistant',status:'streaming'};
 assert.equal(h.render([session,[tail,user,assistant],mark,312000,undefined,true,true])?.contextTokens,status.contextTokens);
 assert.equal(h.render([session,[tail,user],mark,312000,undefined,true,true]),undefined);h.dispose();
});

for (const tokens of [0, 4096]) test(`first send keeps an authoritative empty-history estimate of ${tokens}`, async () => {
 const h=hookHarness();const empty={...session,messageCount:0};
 h.render([empty,[],undefined,312000,undefined,true]);
 h.requests[0].resolve({status:{...status,contextTokens:tokens,contextGeneration:0}});
 assert.equal((await h.flush())?.contextTokens,tokens);
 const user={id:'first-user',role:'user',content:'hello',createdAt:'first'};
 assert.equal(h.render([empty,[user],undefined,312000,undefined,true,false])?.contextTokens,tokens);
 const assistant={id:'first-answer',role:'assistant',content:'',status:'streaming',createdAt:'second'};
 assert.equal(h.render([empty,[user,assistant],undefined,312000,undefined,true,true])?.contextTokens,tokens);
 assert.ok(h.requests.length>1,'carry must keep requesting authoritative status');h.dispose();
});

for(const admitted of [false,true]) for(const [label,oldStart,nextStart,decreased] of [
 ['missing',undefined,undefined,false],['unchanged',10,10,false],
 ['deleted-missing',undefined,undefined,true],['deleted-unchanged',10,10,true],
 ['deleted-advanced',10,11,true],['unknown-old',undefined,11,false],
 ['unknown-new',10,undefined,false],['invalid',10,Infinity,false],
 ['fractional',10,11.5,false],['negative',-1,1,false],
]) test(`prefix removal needs pagination evidence (${label}, admission=${admitted})`,async()=>{
 const h=hookHarness(),a={id:'a1',role:'user'},b={id:'a2',role:'assistant'};
 h.render([session,[a,b,tail],mark,312000,undefined,true,false,oldStart]);
 h.requests[0].resolve({status});await h.flush();
 const next={...session,updatedAt:'changed',messageCount:session.messageCount-(decreased?1:0)};
 const busy=admitted?undefined:{sessionId:session.id,isRunning:true};
 assert.equal(h.render([next,[b,tail],mark,312000,busy,true,admitted,nextStart]),undefined);
 assert.ok(h.requests.length>1);h.dispose();
});
test('pagination evidence must cover every retired parent in both observed projections',async()=>{
 const h=hookHarness(),a={id:'a1',role:'user'},b={id:'a2',role:'assistant'};
 h.render([session,[a,b,tail],mark,312000,undefined,true,false,10]);
 h.requests[0].resolve({status});await h.flush();
 assert.equal(h.render([{...session,updatedAt:'changed'},[tail],mark,312000,undefined,true,true,11]),undefined);h.dispose();
});

test('image context renders localized unknown, zero and N, including decreases without token changes',async()=>{
 const {createInstance}=await import('i18next');
 const {en}=await import('../../../packages/i18n/src/locales/en/index.ts');
 const {zhCN}=await import('../../../packages/i18n/src/locales/zh-CN/index.ts');
 for(const [lng,resources,label,values] of [
  ['en',en,'Image context',['—','0 images','6 images','1 image','—']],
  ['zh-CN',zhCN,'图片上下文',['—','0 张','6 张','1 张','—']],
 ]){
  const i18n=createInstance();await i18n.init({lng,resources:{[lng]:{translation:resources}}});
  for(const [index,count] of [undefined,0,6,1,undefined].entries()){
   const props=inspect([tail],{},[],[mark],{...status,contextImageCount:count});
   const all=nodes(render(props.contextTokens,'used',tail.usage,true,{contextImageCount:props.contextImageCount,t:i18n.t.bind(i18n)}));
   const row=all.find(n=>n.props?.className==='context-inspector-summary-row'&&nodes(n).some(c=>c.type==='strong'&&c.props.children===label));
   assert.ok(row);assert.equal(nodes(row).find(n=>n.type==='span').props.children,values[index]);
   assert.ok(!all.find(n=>n.type==='button').props.ariaLabel.includes('6 images'),'token ring aria is not an image count');
  }
 }
});

test('live image count decreases, clears on missing fields, and cannot cross sessions or carried turns',async()=>{
 const h=hookHarness();
 const live={...status,contextImageCount:6};
 assert.equal(h.render([session,[tail],mark,312000,live]).contextImageCount,6);
 assert.equal(h.render([session,[tail],mark,312000,{...live,contextImageCount:1}]).contextImageCount,1);
 assert.equal(h.render([session,[tail],mark,312000,status]).contextImageCount,undefined);
 h.render([session,[tail],mark,312000,live]);
 const sent={id:'new-user',role:'user',createdAt:'later'};
 assert.equal(h.render([session,[tail,sent],mark,312000,{sessionId:'a',isRunning:true,currentTurnId:'new'}])?.contextImageCount,undefined);
 assert.equal(h.render([{...session,id:'b'},[tail],mark,312000,undefined])?.contextImageCount,undefined);
 h.requests.at(-1).resolve({status:{...status,sessionId:'b',contextImageCount:0}});
 assert.equal((await h.flush()).contextImageCount,0);h.dispose();
});

test('token-only reload cache cannot suppress authoritative image reconstruction',async()=>{
 const h=hookHarness();write(key(),status,h.storage);
 assert.equal(h.render()?.contextImageCount,undefined);
 assert.equal(h.requests.length,1);
 h.requests[0].resolve({status:{...status,contextImageCount:6}});
 assert.equal((await h.flush()).contextImageCount,6);
 assert.equal(h.requests.length,1);h.dispose();
});


test('cached send continuity refreshes images without allowing old reads or statuses across checkpoints',async()=>{
 const h=hookHarness();write(key(),status,h.storage);
 assert.equal(h.render()?.contextTokens,status.contextTokens);
 const sent=[tail,optimisticUserMessage('sent','prompt',[],'later')];
 const sending=[session,sent,mark,312000,undefined,true,true];
 const carried=h.render(sending);
 assert.equal(carried?.contextTokens,status.contextTokens);
 assert.equal(carried?.contextImageCount,undefined);
 assert.equal(nodes(render(carried.contextTokens)).find(n=>n.props?.className==='context-inspector-ring-value').props.children,'83%');
 assert.equal(h.requests.length,2,'cached display cannot suppress the send refresh');
 h.requests[0].resolve({status:{...status,contextImageCount:6}});
 assert.equal((await h.flush())?.contextImageCount,undefined,'pre-send read is retired');
 h.requests[1].resolve({status:{...status,contextImageCount:2}});
 assert.equal((await h.flush())?.contextImageCount,2);
 const checkpoint={...mark,id:'cp31',generation:31};
 const old={...status,contextImageCount:6};
 assert.equal(h.render([session,sent,checkpoint,312000,old,true,true]),undefined);
 h.requests.at(-1).resolve({status:{...status,contextGeneration:31,contextTokens:8000,contextImageCount:0}});
 const fresh=await h.flush();
 assert.equal(fresh?.contextTokens,8000);
 assert.equal(fresh?.contextImageCount,0);
 assert.equal(h.render([session,sent,checkpoint,312000,{...old},true,true])?.contextImageCount,0,'old live generation cannot replace the checkpoint');
 assert.equal(read(key(),h.storage)?.contextTokens,status.contextTokens,'admitted idle-looking status is not persisted');
 h.dispose();
});


const confirmedStatus = { ...status, contextTokens:249600, contextDisplayTokens:249600, contextUsageState:'actual', contextImageCount:6 };
const pendingStatus = { ...status, contextTokens:46800, contextDisplayTokens:249600, contextUsageState:'awaiting', contextImageCount:0 };
function displayed(snapshot, checkpoint=mark) { return inspect([tail],{},[],[checkpoint],snapshot); }
function ring(snapshot) {
 const view=displayed(snapshot);
 return nodes(render(view?.contextTokens,'used',tail.usage,false,{contextUsageState:view?.contextUsageState}))
   .find(n=>n.props?.className==='context-inspector-ring-value')?.props.children;
}
test('installed compaction displays 80%, never estimated 15%, until generation-confirmed 25%',()=>{
 const h=hookHarness();
 assert.equal(ring(h.render([session,[tail],mark,312000,confirmedStatus])),'80%');
 const nextMark={...mark,id:'cp31',generation:31};
 const installed={...pendingStatus,contextGeneration:31};
 let snapshot=h.render([session,[tail],nextMark,312000,installed]);
 assert.equal(ring(snapshot),'80%');assert.equal(snapshot.contextTokens,46800);
 assert.equal(snapshot.contextImageCount,0);assert.equal(snapshot.contextGeneration,31);
 const paused={...installed,isRunning:false,currentTurnId:undefined};
 assert.equal(ring(h.render([session,[tail],nextMark,312000,paused])),'80%');
 // A stale old request/frame must not end pending or restore old images.
 snapshot=h.render([session,[tail],nextMark,312000,{...confirmedStatus}]);
 assert.notEqual(snapshot?.contextUsageState,'actual');
 const fresh={...installed,contextTokens:78000,contextDisplayTokens:78000,contextUsageState:'actual'};
 assert.equal(ring(h.render([session,[tail],nextMark,312000,fresh])),'25%');
 h.dispose();
});
test('pending confirmation survives durable display cache and cold reads without overriding the new budget/images',async()=>{
 const h=hookHarness();write(key(),pendingStatus,h.storage);
 assert.equal(ring(h.render()),'80%');
 h.requests[0].resolve({status:{...pendingStatus,contextDisplayTokens:undefined,contextImageCount:2,contextTokens:47000}});
 const cold=await h.flush();
 assert.equal(ring(cold),'80%');assert.equal(cold.contextUsageState,'awaiting');
 assert.equal(cold.contextTokens,47000);assert.equal(cold.contextImageCount,2);
 assert.equal(read(key(),h.storage).contextDisplayTokens,249600);
 h.dispose();
});
test('pending cache is isolated across sessions, models, providers, generations and revisions',()=>{
 const s=store();write(key(),pendingStatus,s);
 for(const scope of [{...session,id:'b'},{...session,modelId:'other'},{...session,providerId:'other'},{...session,updatedAt:'edited'}]) {
  assert.equal(read(identity(scope,[tail],mark,312000),s),undefined);
 }
 assert.equal(read(identity(session,[tail],{...mark,generation:31},312000),s),undefined);
 assert.equal(read(identity(session,[tail],mark,256000),s),undefined);
});
test('cold unknown and legacy estimated cache cannot fabricate confirmed occupancy',async()=>{
 for(const state of ['awaiting','estimated']) {
  const h=hookHarness();
  h.render();h.requests[0].resolve({status:{...pendingStatus,contextUsageState:state,contextDisplayTokens:undefined}});
  const cold=await h.flush();assert.equal(ring(cold),undefined);
  assert.equal(displayed(cold).contextUsageState,state);h.dispose();
 }
 const s=store();write(key(),status,s);
 assert.equal(read(key(),s).contextUsageState,'estimated');assert.equal(ring(read(key(),s)),undefined);
 const data=new Map([['asterdesk.context-estimates.v1',JSON.stringify({a:{fingerprint:key().fingerprint,generation:30,tokens:46800,window:312000,savedAt:1}})]]);
 assert.equal(read(key(),{getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)}),undefined);
});
test('pending UI labels the old percentage and waiting state in tooltip, accessibility and open inspector',()=>{
 const all=nodes(render(249600,'used',tail.usage,true,{contextUsageState:'awaiting'}));
 const button=all.find(n=>n.type==='button');
 assert.match(button.props.tooltip,/usageContextBeforeCompaction/);
 assert.match(button.props.ariaLabel,/usageContextAwaiting/);
 assert.ok(all.some(n=>n.props?.role==='status'));
 assert.equal(all.find(n=>n.props?.className==='context-inspector-ring-value')?.props.children,'80%');
 // Still waiting for the first estimate: no entry at all, not an empty ring.
 assert.equal(render(undefined,'used',tail.usage,true,{contextUsageState:'awaiting'}),null);
 assert.ok(!nodes(render(78000,'used',tail.usage,true,{contextUsageState:'actual'})).some(n=>n.props?.role==='status'));
});
