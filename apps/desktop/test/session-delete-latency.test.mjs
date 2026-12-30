import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import ts from 'typescript';
import vm from 'node:vm';
import * as shared from '@asterdesk/shared';
import {visibleAfterSessionDeletion} from '../src/lib/session-deletion.ts';
import {TabPredictionCache} from '../src/lib/tab-prediction-cache.ts';
import * as drafts from '../src/lib/composer-draft-cache.ts';
const nativeRequire=createRequire(import.meta.url);
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
function compile(path,modules) {
 const code=ts.transpileModule(readFileSync(new URL(path,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const module={exports:{}};
 new Function('require','exports','module',code)(id=>id.startsWith('node:')?nativeRequire(id):modules[id]??{},module.exports,module);
 return module.exports;
}
function fixture() {
 const gate=deferred(),calls=[];
 const rows=new Map();
 const tabPredictionCache=new TabPredictionCache({
  getItem:key=>rows.get(key)??null,setItem:(key,value)=>rows.set(key,value),removeItem:key=>rows.delete(key),
 });
 for(const id of ['old','other']) tabPredictionCache.save(id,{turnId:'turn',text:id});
 const records=['runningSessions','agentStatuses','sessionOutcomes','queuedPrompts','workPanelContexts','pendingPermissions','pendingAsks','latestTurnResults','planningStates','taskSlots','taskSlotActions','pendingPlans','planCheckpoints','sessionCompactions','sessionHistory','sessionMeta'];
 let state={sessions:[{id:'old',title:'Original'},{id:'other',title:'Other'}],sessionDeletionStates:{},page:'chat',activeSessionId:'old',messages:['draft transcript'],navStack:[{page:'chat',sessionId:'old'}],navIndex:0,resetWorkPanelContext(){calls.push('reset')},refreshSessions(){throw Error('unnecessary refresh')}};
 for(const key of records)state[key]={old:'keep until confirmed',other:'keep'};
 const runtime=Object.fromEntries(['pendingSessionConfigurations','sessionTranscriptCache','sessionHistoryCache','liveSessionTranscripts'].map(key=>[key,new Map([['old','cached'],['other','cached']])]));
 const omit=(record,id)=>Object.fromEntries(Object.entries(record).filter(([key])=>key!==id));
 drafts.resetComposerDraftCache();
 drafts.captureComposerDraft('old','unsent',[]);
 drafts.captureComposerDraft('other','elsewhere',[]);
 const slice=compile('../src/stores/slices/project-slice.ts',{'../../lib/composer-draft-cache':drafts,'../../lib/tab-prediction-cache':{tabPredictionCache},'../../lib/api':{api:{deleteSession:async id=>{calls.push(id);return gate.promise}}},'../../lib/composer-dock-height':{forgetComposerDockHeight:()=>{}},'../../lib/session-deletion':{visibleAfterSessionDeletion},'../../lib/session-panes':{releaseSessionPane:()=>({})},'../../lib/pending-asks':{clearSessionAsks:omit},'../../lib/pending-permissions':{clearSessionPermissions:omit}}).createProjectSlice({get:()=>state,set:update=>{state={...state,...(typeof update==='function'?update(state):update)}},runtime,manualSessionTitles:new Set(),withoutRecordKey:omit,persistCurrentSidebar(){calls.push('persist')}});
 return {gate,calls,slice,runtime,tabPredictionCache,get:()=>state,set:update=>{state={...state,...update}},visible:()=>visibleAfterSessionDeletion(state.sessions,state.sessionDeletionStates)};
}

test('a blocked delete disappears immediately without discarding drafts or pins',async()=>{
 const f=fixture();const deletion=f.slice.deleteSession('old');
 assert.deepEqual(f.visible().map(s=>s.id),['other']);
 assert.equal(f.get().activeSessionId,'old');assert.deepEqual(f.get().messages,['draft transcript']);
 assert.equal(f.get().queuedPrompts.old,'keep until confirmed');assert.equal(f.get().sessionMeta.old,'keep until confirmed');
 assert.equal(f.runtime.sessionTranscriptCache.get('old'),'cached');assert.deepEqual(f.calls,['old']);
 assert.equal(f.tabPredictionCache.read('old')?.text,'old');
 assert.equal(drafts.readComposerDraft('old').text,'unsent');
 const duplicate=f.slice.deleteSession('old');assert.deepEqual(f.calls,['old']);
 f.gate.resolve({ok:true});await Promise.all([deletion,duplicate]);
 drafts.captureComposerDraft('old','late unmount',[]);
 assert.equal(drafts.readComposerDraft('old'),undefined);
 assert.equal(drafts.readComposerDraft('other').text,'elsewhere');
 assert.equal(f.tabPredictionCache.read('old'),undefined);
 assert.equal(f.tabPredictionCache.read('other')?.text,'other');
 assert.equal(f.get().sessionDeletionStates.old,'deleted');assert.equal(f.runtime.sessionTranscriptCache.has('old'),false);
 assert.equal(f.get().queuedPrompts.other,'keep');assert.deepEqual(f.calls,['old','reset','persist']);
});

test('failed deletion restores its row after a concurrent refresh without reverting another session',async()=>{
 const f=fixture();const deletion=f.slice.deleteSession('old');
 const rejected=assert.rejects(deletion,/disk busy/);
 f.set({sessions:[{id:'other',title:'Updated while deleting'},{id:'new',title:'New'}],activeSessionId:'other',messages:['new conversation']});
 f.gate.reject(Error('disk busy'));await rejected;
 assert.equal(drafts.readComposerDraft('old').text,'unsent');
 assert.equal(f.tabPredictionCache.read('old')?.text,'old');
 assert.deepEqual(f.visible().map(s=>s.title),['Original','Updated while deleting','New']);
 assert.equal(f.get().sessionMeta.old,'keep until confirmed');assert.equal(f.get().queuedPrompts.old,'keep until confirmed');
 assert.equal(f.get().activeSessionId,'other');assert.deepEqual(f.get().messages,['new conversation']);
 assert.deepEqual(f.calls,['old']);
});

test('late list responses cannot resurrect completed deletions and separate failures stay isolated',async()=>{
 const f=fixture();const deletion=f.slice.deleteSession('old');f.gate.resolve({ok:true});await deletion;
 assert.deepEqual(visibleAfterSessionDeletion([{id:'old'},{id:'other'}],f.get().sessionDeletionStates),[{id:'other'}]);
 await f.slice.deleteSession('old');assert.equal(f.calls.filter(v=>v==='old').length,1);
 assert.deepEqual(visibleAfterSessionDeletion([{id:'a'},{id:'b'},{id:'c'}],{a:'pending',b:'deleted'}),[{id:'c'}]);
});

test('IPC deletion records each stage and retains cleanup ordering',async()=>{
 const handlers=new Map(),calls=[],logs=[];
 const hostGate=deferred(),runtimeGate=deferred();
 compile('../electron/main/ipc/session-ipc.ts',{'@asterdesk/shared':shared,'../runtime/session-experts':{expertProcesses:{release:async()=>{}}}}).registerSessionIpc({
  registrar:{handle:(name,fn)=>handlers.set(name,fn)},getHost:()=>({call:async()=>{calls.push('host');return hostGate.promise}}),
  getSidecar:()=>({clearProjectInstructionRoot(){},clearVendorAuthBindings(){},call:async()=>{calls.push('runtime');return runtimeGate.promise}}),
  dataDir:'unused',activeTurns:new Map(),acquireSessionOperation:async()=>()=>{},sessionProjects:new Map(),persistenceOutbox:{assertRecoveryReady:async()=>{},dropSession:async()=>calls.push('outbox')},
  releaseBrowserSession:()=>calls.push('browser'),logger:{app:(category,level,message,data)=>logs.push({message,data})},
 });
 const promise=handlers.get(shared.IPC.invoke.sessionDelete)('s');await new Promise(setImmediate);assert.deepEqual(calls,['host']);
 hostGate.resolve({ok:true});await new Promise(setImmediate);assert.deepEqual(calls,['host','browser','outbox','runtime']);
 runtimeGate.resolve({ok:true});assert.deepEqual(await promise,{ok:true});
 const timing=logs.find(x=>x.message==='session delete timing').data.data;
 assert.equal(timing.stage,'complete');for(const key of ['hostMs','browserMs','outboxMs','runtimeMs','totalMs'])assert.ok(Number.isFinite(timing[key]));
});

test('sidebar completion does not steal navigation from a newly selected or loading session',async()=>{
 const source=readFileSync(new URL('../src/components/Sidebar.tsx',import.meta.url),'utf8');
 const ast=ts.createSourceFile('Sidebar.tsx',source,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
 let declaration;
 function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(ast)==='deleteSession')declaration=node.getText(ast);else ts.forEachChild(node,visit)}
 visit(ast);assert.ok(declaration);
 for(const switchTo of [null,{activeSessionId:'new'},{selectingSessionId:'loading'}, {page:'settings'}]){
  const f=fixture(),selected=[];
  const context=vm.createContext({exports:{},closeMenus(){},assistantSessionIds:new Set(),activeSessionId:'old',temporarySessions:f.get().sessions,projectEntries:[],sessionMeta:{},sessionArchived:()=>false,
   useAppStore:{getState:f.get},deleteSessionAction:f.slice.deleteSession,selectProjectSession:async session=>selected.push(session.id),newSession:async()=>selected.push('new'),reportError:error=>{throw error}});
  vm.runInContext(ts.transpileModule('const '+declaration+'; exports.remove=deleteSession;',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,context);
  const deletion=context.exports.remove(f.get().sessions[0]);
  if(switchTo)f.set(switchTo);
  f.gate.resolve({ok:true});await deletion;
  assert.deepEqual(selected,switchTo?[]:['other']);
 }
});
