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

test('hook restores idle startup, rejects live fallback and cannot rebind an old frame after switching sessions',()=>{
 const source=readFileSync(new URL('../src/hooks/useContextUsageSnapshot.ts',import.meta.url),'utf8');
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const s=store(),effects=[],refs=[];let cursor=0;
 const exports={};
 new Function('require','exports',js)((name)=>{
  if(name==='../lib/api')return {api:{getStatus:async()=>({status:{sessionId:'a',isRunning:false}})}};
  if(name==='react')return {useState:()=>[undefined,()=>{}],useMemo:f=>f(),useEffect:f=>effects.push(f),useRef:v=>{const i=cursor++;return refs[i]??(refs[i]={current:v})}};
  if(name==='../lib/context-usage-snapshot')return {...snapshotExports,readContextEstimate:k=>read(k,s),writeContextEstimate:(k,v)=>write(k,v,s)};
  throw Error(name);
 },exports);
 const run=(sess,st)=>{cursor=0;const value=exports.useContextUsageSnapshot(sess,[tail],mark,312000,st);effects.splice(0).forEach(f=>f());return value;};
 run(session,status);assert.equal(read(key(),s).contextTokens,259431);
 assert.equal(run(session,{sessionId:'a',isRunning:false}).contextTokens,259431);
 assert.equal(run(session,{sessionId:'a',isRunning:true}).contextTokens,undefined);
 const changed={...session,updatedAt:'edited'};
 run({...session,id:'b'},{...status,sessionId:'b'});run(changed,status);
 assert.equal(read(identity(changed,[tail],mark,312000),s),undefined);
 run(changed,{...status,contextTokens:260000});
 assert.equal(read(identity(changed,[tail],mark,312000),s).contextTokens,260000);
});


test('cold hook fetches missing estimate, publishes it locally and ignores cancelled responses', async () => {
 const source=readFileSync(new URL('../src/hooks/useContextUsageSnapshot.ts',import.meta.url),'utf8');
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const effects=[],refs=[];let cursor=0,local,resolve,calls=0;
 const exports={};
 new Function('require','exports',js)((name)=>{
  if(name==='../lib/api')return {api:{getStatus:()=>{calls++;return new Promise(r=>resolve=r)}}};
  if(name==='react')return {useState:()=>[local,v=>local=v],useMemo:f=>f(),useEffect:f=>effects.push(f),useRef:v=>{const i=cursor++;return refs[i]??(refs[i]={current:v})}};
  if(name==='../lib/context-usage-snapshot')return {...snapshotExports,readContextEstimate:()=>undefined,writeContextEstimate:()=>{}};
  throw Error(name);
 },exports);
 const run=(sess,st)=>{cursor=0;const value=exports.useContextUsageSnapshot(sess,[tail],mark,312000,st);const cleanup=effects.splice(0).map(f=>f());return {value,cleanup};};
 let first=run(session,undefined);assert.equal(first.value,undefined);assert.equal(calls,1);
 resolve({status});await Promise.resolve();assert.equal(run(session,undefined).value.contextTokens,259431);
 const switched=run({...session,id:'b'},undefined);assert.equal(switched.value,undefined);
 switched.cleanup.forEach(f=>f?.());resolve({status:{...status,sessionId:'b'}});await Promise.resolve();
 assert.equal(local.status.sessionId,'a');
 const before=calls;assert.equal(run(session,{sessionId:'a',isRunning:true}).value.isRunning,true);assert.equal(calls,before);
});
