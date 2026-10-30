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
const session = { id:'a', updatedAt:'updated-1', messageCount:300, providerId:'p',modelId:'m',thinkingLevel:'high' };
const tail = {id:'last',role:'assistant',content:'private text',status:'complete',createdAt:'date',providerId:'p',modelId:'m',usage:{inputTokens:180215,outputTokens:0,totalTokens:180215}};
const mark = {id:'cp30',generation:30,throughMessageId:'old',summaryTokens:4000};
const status = {sessionId:'a',isRunning:false,modelId:'m',contextTokens:259431,contextWindow:312000,contextGeneration:30};
const key=()=>identity(session,[tail],mark,312000);
function store(){ let raw=null;return {getItem:()=>raw,setItem:(_,s)=>{raw=s},raw:()=>raw}; }

test('restart restores runtime estimate, never the 180215 historical request peak',()=>{
 const s=store(); assert.equal(inspect([tail],{},[]).contextTokens,undefined);
 write(key(),status,s);const restored=read(key(),s);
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
function render(tokens,display='used'){
 const exports={};const js=ts.transpileModule(component,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 new Function('require','exports',js)((name)=>{
  if(name==='react/jsx-runtime')return require(name);
  if(name==='react')return {useId:()=>'',useRef:()=>({current:null}),useState:(v)=>[v,()=>{}],useCallback:f=>f,useEffect:()=>{},useLayoutEffect:()=>{}};
  if(name==='react-i18next')return {useTranslation:()=>({t:(key)=>key==='chat.usageThroughputUnavailable'?'—':key})};
  if(name==='../stores/app-store')return {useAppStore:f=>f({activeSessionId:'a',sessionCompactions:{},settings:{contextUsageDisplay:display}})};
  if(name==='../lib/context-usage')return usage;
  if(name==='@asterdesk/shared')return {formatCompactTokenCount:n=>String(n)};
  if(name==='./ui')return {TooltipButton:'button'};
  return {};
 },exports);
 const shell=exports.ContextUsageInspector({usage:tail.usage,turnUsage:tail.usage,contextTokens:tokens,contextWindow:312000,tools:[]});
 return shell.type(shell.props);
}
function nodes(root){return root&&typeof root==='object'?[root,...[].concat(root.props?.children??[]).flatMap(nodes)]:[];}
test('unknown occupancy renders neither a provider percentage nor a fake full/empty ring',()=>{
 for(const mode of ['used','remaining']){
  const tree=render(undefined,mode),all=nodes(tree);
  assert.equal(all.find(n=>n.props?.className==='context-inspector-ring-value').props.children,'—');
  assert.equal(tree.props['data-level'],'comfortable');
  const ring=all.find(n=>n.props?.className==='context-inspector-ring-progress');
  assert.equal(ring.props.strokeDashoffset,ring.props.strokeDasharray);
  assert.ok(!all.find(n=>n.type==='button').props.ariaLabel.includes('%'));
 }
 const known=nodes(render(259431)).find(n=>n.props?.className==='context-inspector-ring-value');assert.equal(known.props.children,'83%');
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

test('settled runtime estimates survive terminal frames; new turns never reuse idle cache',()=>{
 const h=hookHarness();
 h.render([session,[tail],mark,312000,status]);assert.equal(read(key(),h.storage).contextTokens,259431);
 assert.equal(h.render([session,[tail],mark,312000,{...status,isRunning:false,currentTurnId:undefined}]).contextTokens,259431);
 assert.equal(h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:false}]).contextTokens,259431);
 assert.equal(h.requests.length,0);
 assert.equal(h.render([session,[tail],mark,312000,{sessionId:'a',isRunning:true,currentTurnId:'new'}])?.contextTokens,undefined);
 assert.equal(h.requests.length,1);h.dispose();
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
 assert.equal(h.requests.length,1);h.dispose();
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
