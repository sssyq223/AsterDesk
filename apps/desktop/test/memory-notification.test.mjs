import * as shared from '@asterdesk/shared';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import ts from 'typescript';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
const require=createRequire(import.meta.url);
function load(file,deps={}) {
 const js=ts.transpileModule(fs.readFileSync(new URL(file,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const m={exports:{}};new Function('require','module','exports',js)((name)=>deps[name]??require(name),m,m.exports);return m.exports;
}
const {latestSessionOutcomes}=load('../../../packages/shared/src/session-outcomes.ts');
const memory={id:'memory:one',kind:'memory.pending',sessionId:'s',sessionTitle:'Session',turnId:'',memoryCandidateId:'one',memoryTitle:'Reply preference',createdAt:'2026-10-23T12:00:00Z'};
const task={id:'task',kind:'task.failed',sessionId:'s',sessionTitle:'Session',turnId:'turn',createdAt:'2026-10-23T11:00:00Z'};
test('memory inbox entries do not masquerade as completed task outcomes',()=>{assert.deepEqual(latestSessionOutcomes([memory,task]),{s:'failed'});assert.deepEqual(latestSessionOutcomes([memory]),{});});
const {inboxNotifications,inboxUnreadCount}=load('../src/lib/notification-inbox.ts');
test('pending memories stay visible and count toward the bell',()=>{assert.equal(inboxNotifications([memory,task,{...task,id:'done',kind:'task.completed'}]).length,2);assert.equal(inboxUnreadCount([memory,task]),2);});
function catalogFixture(){
 let state={notifications:[memory,task],sessionOutcomes:{s:'failed'},unreadNotificationCount:2};const opened=[],selected=[],reads=[];
 const api={markNotificationRead:async id=>reads.push(id)};
 const {createCatalogSlice}=load('../src/stores/slices/catalog-slice.ts',{'../../lib/assistant-presentation':{rememberAssistantSessionId(){},syncAssistantSessionIds(){}},'../../lib/assistant-chime':{notifyAssistantChime(){}},'../../lib/api':{api},'../../lib/sidebar-session-status':{latestSessionOutcomes},'../../lib/sidebar-assistant-identity':load('../src/lib/sidebar-assistant-identity.ts'),'../../lib/notification-inbox':load('../src/lib/notification-inbox.ts'),'../../lib/memory-notification':{openMemoryConfirmation:(...args)=>opened.push(args)}});
 const slice=createCatalogSlice({get:()=>state,set:update=>Object.assign(state,typeof update==='function'?update(state):update),catalogRuntime:{},sessionRuntime:{beginNavigationIntent:()=>1,navigationIntentIsCurrent:()=>true},decorateSessions:x=>x,withoutRecordKey:(record,key)=>Object.fromEntries(Object.entries(record).filter(([k])=>k!==key))});
 Object.assign(state,slice,{selectSession:async(...args)=>selected.push(args)});return {state,opened,selected,reads};
}
test('viewing a session reads task results but not pending memory',async()=>{const f=catalogFixture();await f.state.acknowledgeSessionOutcome('s');assert.deepEqual(f.reads,['task']);assert.equal(f.state.notifications[0].readAt,undefined);});
test('opening memory notification targets exact candidate without changing conversation',async()=>{const f=catalogFixture();await f.state.openNotification('memory:one');assert.deepEqual(f.opened,[['s','one']]);assert.equal(f.selected.length,0);assert.deepEqual(f.reads,['memory:one']);});
const policy=load('../electron/main/notification-policy.ts');
function nativeFixture(mode,focused=false){
 class FakeNotification extends EventEmitter {static isSupported(){return true;}show(){if(mode==='throw')throw Error('test');queueMicrotask(()=>this.emit(mode==='fail'?'failed':'show',{},'test-error'));}}
 const handlers=new Map();const {registerNotificationIpc}=load('../electron/main/ipc/notification-ipc.ts',{'@asterdesk/shared':shared,'electron':{Notification:FakeNotification},'../notification-policy':policy});
 const {createNativeNotificationDelivery}=load('../electron/main/native-notification-delivery.ts');
 const delivery=createNativeNotificationDelivery({supported:()=>true,allowed:notice=>policy.shouldShowNativeNotification({...notice,windowVisible:true,windowFocused:focused,viewingSessionId:focused?'s':null}),create:()=>new FakeNotification(),activate:()=>{},log:()=>{}});
 registerNotificationIpc({registrar:{handle:(name,fn)=>handlers.set(name,fn)},getHost:()=>null,setViewingSessionId:()=>{},showNativeNotification:delivery.show});
 const {IPC}=shared;return handlers.get(IPC.invoke.notificationShowNative);
}
test('native success requires show acknowledgement',async()=>{assert.deepEqual(await nativeFixture('show')({id:'n',sessionId:'s',title:'Test'}),{shown:true});});
test('native asynchronous failure is not reported as success',async()=>{assert.deepEqual(await nativeFixture('fail')({id:'n',sessionId:'s',title:'Test'}),{shown:false,reason:'delivery-failed'});});
test('native synchronous exception is not reported as success',async()=>{assert.deepEqual(await nativeFixture('throw')({id:'n',sessionId:'s',title:'Test'}),{shown:false,reason:'show-threw'});});
test('focused interactive suppression is retained; task announcements still show',async()=>{const notify=nativeFixture('show',true);assert.deepEqual(await notify({id:'n',sessionId:'s',title:'Test',kind:'interactive'}),{shown:false,reason:'visible-interactive-request'});assert.deepEqual(await notify({id:'n',sessionId:'s',title:'Test',kind:'task'}),{shown:true});});
