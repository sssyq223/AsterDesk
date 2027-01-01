import assert from 'node:assert/strict';
import zhCN from '../../../packages/i18n/src/locales/zh-CN/index.ts';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import ts from 'typescript';
import { visibleAfterSessionDeletion } from '../src/lib/session-deletion.ts';
const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
function compile(source,modules,storage) {
  const {outputText}=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX}});
  const module={exports:{}};
  new Function('require','exports','module','localStorage','crypto',outputText)(id=>{if(id==='../../lib/session-deletion')return {visibleAfterSessionDeletion};assert(id in modules,id);return modules[id]},module.exports,module,storage,{randomUUID});
  return module.exports;
}
function attemptFixture() {
  const values=new Map(),calls=[],receipt={sessionId:'fresh',retiredSessionIds:['old']};let refreshFailure=false,rpcFailure=false;
  const storage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value),removeItem:key=>values.delete(key)};
  const store={forgetRetiredAssistantSessions:ids=>calls.push(['forget',ids]),async refreshSessions(){calls.push(['refresh']);if(refreshFailure)throw Error('refresh failed')},async selectSession(id,options){calls.push(['select',id,options])},setPage:page=>calls.push(['page',page])};
  const modules={'./api':{api:{async assistantRestart(input){calls.push(['restart',input]);if(rpcFailure)throw Error('lost IPC response');return receipt},async assistantSnapshot(){calls.push(['snapshot']);return {primarySessionId:'fresh'}},async getSettings(){return {assistantPersona:'',assistantTimeAwareness:false,defaultModelId:'shared'}}}},'../stores/app-store':{useAppStore:{getState:()=>store,setState:value=>calls.push(['settings',value])}}};
  const {createAssistantRestartAttempt}=compile(read('../src/lib/assistant-restart.ts'),modules,storage);
  return {calls,values,storage,create:createAssistantRestartAttempt,refreshFailure:v=>refreshFailure=v,rpcFailure:v=>rpcFailure=v};
}
test('refresh failure retries only presentation, preserving request and committed receipt',async()=>{
  const f=attemptFixture(),attempt=f.create();f.refreshFailure(true);
  await assert.rejects(attempt.run(),/refresh failed/);assert.equal(attempt.committed,true);assert.equal(f.values.size,1);
  f.refreshFailure(false);await attempt.run();assert.equal(f.calls.filter(([m])=>m==='restart').length,1);assert.equal(f.values.size,0);
  assert.deepEqual(f.calls.find(([m])=>m==='forget')[1],['old']);assert.deepEqual(f.calls.find(([m])=>m==='select'),['select','fresh',{skipModelPin:true}]);
  assert.equal(f.calls.find(([m])=>m==='settings')[1].settings.assistantTimeAwareness,false);
});
test('lost response or dialog remount retries a persisted request ID, never a new reset',async()=>{
  const f=attemptFixture();f.rpcFailure(true);await assert.rejects(f.create().run(),/lost/);
  const first=f.calls.find(([m])=>m==='restart')[1];assert.equal(first.confirmed,true);assert.deepEqual(Object.keys(first).sort(),['confirmed','requestId']);
  f.rpcFailure(false);await f.create().run();assert.deepEqual(f.calls.filter(([m])=>m==='restart').map(([,p])=>p.requestId),[first.requestId,first.requestId]);
});
test('invalid intent and unavailable persistence fail before destructive IPC',async()=>{
  const f=attemptFixture();f.values.set('asterdesk.assistant.restart.request.v1','invalid');await assert.rejects(f.create().run(),/无效/);assert.equal(f.calls.length,0);
  f.values.clear();f.storage.setItem=()=>{throw Error('storage denied')};await assert.rejects(f.create().run(),/storage denied/);assert.equal(f.calls.length,0);
});
function dialogFixture() {
  const slots=[];let cursor=0,runs=0,closed=0,locked=false,ended=0,selected;let resolve,reject;
  let pending=new Promise((ok,fail)=>{resolve=ok;reject=fail});
  const attempt={committed:false,run(){runs++;return pending}};
  const jsx=(type,props)=>({type,props});
  const modules={'react-i18next':{useTranslation:()=>({t:key=>zhCN.assistantRestart[key.split('.')[1]]})},react:{useState:value=>{const i=cursor++;if(!(i in slots))slots[i]=value;return [slots[i],v=>slots[i]=v]},useRef:value=>{const i=cursor++;return slots[i]??(slots[i]={current:value})},useEffect:()=>{}},'react/jsx-runtime':{jsx,jsxs:jsx},'./CentralDialog':{CentralDialog:'modal'},'./ui':{Button:'button'},'../lib/blocking-overlay':{useBlockingOverlay(){}},'../lib/assistant-restart':{createAssistantRestartAttempt:()=>attempt},'./assistant-persona.css':{}};
  const {AssistantRestartDialog}=compile(read('../src/components/AssistantRestartDialog.tsx'),modules);
  const props={onClose(){closed++},beginOperation(){if(locked)return false;locked=true;return true},endOperation(){locked=false;ended++},onRestarted(id){selected=id}};
  const render=()=>{cursor=0;return AssistantRestartDialog(props)};
  const section=()=>render().props.children;
  const buttons=()=>section().props.children.at(-1).props.children;
  return {render,section,buttons,attempt,get runs(){return runs},get closed(){return closed},get ended(){return ended},get selected(){return selected},resolve:v=>resolve(v),reject:e=>reject(e),lock:v=>locked=v,retry(){pending=Promise.resolve({sessionId:'fresh'})}};
}
function text(node){if(typeof node==='string')return node;if(Array.isArray(node))return node.map(text).join('');return node?.props?text(node.props.children):''}
test('confirmation distinguishes cleared and preserved data and performs nothing on open/cancel',()=>{
  const f=dialogFixture();assert.equal(f.section().props.role,'alertdialog');
  const scope=f.section().props.children[1].props.children.find(child=>child.props.className==='assistant-restart-scope');
  const [removed,kept]=scope.props.children;
  assert.match(text(removed),/聊天记录/);assert.doesNotMatch(text(removed),/项目文件/);
  assert.match(text(kept),/项目文件/);assert.doesNotMatch(text(kept),/聊天记录/);
  const content=text(f.section());for(const expected of ['不是重启应用','将清除','聊天记录','任务台账','角色','时间感知','模型与权限','关联索引','将保留','项目文件','项目登记','普通工作会话','每日记忆与长期记忆','每次询问'])assert.ok(content.includes(expected),expected);
  assert.equal(f.runs,0);f.buttons()[0].props.onClick();assert.equal(f.closed,1);assert.equal(f.runs,0);
});
test('explicit confirmation blocks duplicates/dismissal and shares sidebar busy fence',async()=>{
  const f=dialogFixture();f.lock(true);f.buttons()[1].props.onClick();assert.equal(f.runs,0);f.lock(false);
  f.buttons()[1].props.onClick();f.buttons()[1].props.onClick();f.render().props.onClose();assert.equal(f.runs,1);assert.equal(f.closed,0);assert.equal(f.buttons()[0].props.disabled,true);
  f.resolve({sessionId:'fresh'});await new Promise(r=>setImmediate(r));assert.equal(f.closed,1);assert.equal(f.ended,1);assert.equal(f.selected,'fresh');
});
test('committed refresh failure stays visible and offers refresh-only retry',async()=>{
  const f=dialogFixture();f.buttons()[1].props.onClick();f.attempt.committed=true;f.reject(Error('refresh failed'));await new Promise(r=>setImmediate(r));
  assert.equal(f.closed,0);assert.match(text(f.section()),/不会再次清空/);assert.equal(text(f.buttons()[1]),'重试刷新界面');
  f.retry();f.buttons()[1].props.onClick();await new Promise(r=>setImmediate(r));assert.equal(f.runs,2);assert.equal(f.closed,1);
});
test('restart IPC is event-only behind main-window sender guard; cleanup never invokes deletion',()=>{
  const ipc=read('../electron/main/ipc/register.ts'),block=ipc.slice(ipc.indexOf('// Deliberately event-only'),ipc.indexOf('  registerAppIpc'));
  assert.match(block,/IPC\.invoke\.assistantRestart.*assistant\.restart/);assert.match(block,/handleWithEvent\(channel.*assertMainWindowSender\(event\)/);
  const store=read('../src/stores/slices/project-slice.ts'),cleanup=store.slice(store.indexOf('    forgetRetiredAssistantSessions:'),store.indexOf('    deleteSession:'));
  assert.match(cleanup,/clearLocalSessionState/);assert.doesNotMatch(cleanup,/api\.|deleteSession/);
  assert.doesNotMatch(read('../src/lib/assistant-restart.ts'),/deleteSession/);
});


test('retired identity cleanup purges assistant caches only and never calls Host deletion',()=>{
  const source=read('../src/stores/slices/project-slice.ts');
  const records=['runningSessions','agentStatuses','sessionOutcomes','queuedPrompts','workPanelContexts','pendingPermissions','pendingAsks','latestTurnResults','planningStates','taskSlots','taskSlotActions','pendingPlans','planCheckpoints','sessionCompactions','sessionHistory','sessionMeta'];
  let state={sessions:[{id:'old'},{id:'worker'}],activeSessionId:'old',selectingSessionId:'old',messages:['old transcript'],isRunning:false,navStack:[{page:'chat',sessionId:'old'},{page:'chat',sessionId:'worker'}],navIndex:1,resetWorkPanelContext(){},openProjectPaths:['keep-project']};
  for(const key of records)state[key]={old:'remove',worker:'keep'};
  const cacheNames=['pendingSessionConfigurations','sessionTranscriptCache','sessionHistoryCache','liveSessionTranscripts'];
  const runtime=Object.fromEntries(cacheNames.map(key=>[key,new Map([['old','remove'],['worker','keep']])])),manualSessionTitles=new Set(['old','worker']);
  const retired=[],forgottenDrafts=[]; runtime.forgetRetiredAssistant=id=>retired.push(id);
  const omit=(record,id)=>Object.fromEntries(Object.entries(record).filter(([key])=>key!==id));
  const modules={'i18next':{},'../../lib/api':{api:{deleteSession(){throw Error('must not delete')}}},'../../lib/composer-dock-height':{forgetComposerDockHeight:()=>{}},'../../lib/composer-draft-cache':{forgetSessionDraft:id=>forgottenDrafts.push(id)},'../../lib/tab-prediction-cache':{},'../../lib/session-deletion':{},'../../lib/recent-projects':{},'../../lib/session-panes':{releaseSessionPane:()=>({})},'../../lib/pending-asks':{clearSessionAsks:omit},'../../lib/pending-permissions':{clearSessionPermissions:omit},'../../lib/sidebar-preferences':{},'../../lib/sidebar-session-groups':{}};
  const {createProjectSlice}=compile(source,modules);
  const slice=createProjectSlice({get:()=>state,set:update=>{state={...state,...update(state)}},runtime,manualSessionTitles,withoutRecordKey:omit,persistCurrentSidebar(){}});
  slice.forgetRetiredAssistantSessions(['old']);
  assert.deepEqual(retired,['old']);
  assert.deepEqual(forgottenDrafts,['old']);
  assert.deepEqual(state.sessions,[{id:'worker'}]);assert.deepEqual(state.messages,[]);assert.equal(state.activeSessionId,undefined);assert.deepEqual(state.openProjectPaths,['keep-project']);
  for(const key of records)assert.deepEqual(state[key],{worker:'keep'},key);
  for(const key of cacheNames){assert.equal(runtime[key].has('old'),false);assert.equal(runtime[key].get('worker'),'keep')}
  assert.deepEqual([...manualSessionTitles],['worker']);assert.deepEqual(state.navStack,[{page:'chat',sessionId:'worker'}]);
});
