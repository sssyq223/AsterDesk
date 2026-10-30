import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import ts from 'typescript';
import * as shared from '@asterdesk/shared';
const nativeRequire=createRequire(import.meta.url);
const source=readFileSync(new URL('../electron/main/ipc/session-ipc.ts',import.meta.url),'utf8');
const output=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const module={exports:{}};
new Function('require','exports','module',output)(id=>id==='@asterdesk/shared'?shared:id.startsWith('node:')?nativeRequire(id):{},module.exports,module);
function fixture({busy=false,pending=0,fail=false}={}){
 const calls=[],handlers=new Map();let released=0;
 const activeTurns=new Map(busy?[['s','turn']]:[]);
 module.exports.registerSessionIpc({
  registrar:{handle:(name,fn)=>handlers.set(name,fn)},
  getHost:()=>({call:async(method,input)=>{calls.push([method,input]);if(fail)throw Error('disk unavailable');return {ok:true,deletedCount:2}}}),
  getSidecar:()=>({clearProjectInstructionRoot:()=>{},clearVendorAuthBindings:()=>{},call:async(method,input)=>{calls.push([method,input])}}),
  activeTurns,sessionProjects:new Map(),dataDir:'unused',
  persistenceOutbox:{flush:async()=>calls.push(['flush']),size:id=>{assert.equal(id,'s');return pending}},
  logger:{app:()=>{}},plugins:{broadcastEvent:()=>{}},sessionCapabilityContext:async()=>({}),enrichSession:s=>s,
  acquireSessionOperation:async id=>{assert.equal(id,'s');calls.push(['lock']);return()=>{released++}},stripWinLongPrefix:s=>s,
 });
 return {calls,invoke:input=>handlers.get(shared.IPC.invoke.sessionDeleteMessage)(input),released:()=>released};
}
test('delete IPC sends identities after persistence drains and disposes only after success',async()=>{
 const f=fixture();assert.deepEqual(await f.invoke({sessionId:'s',messageId:'m'}),{ok:true,deletedCount:2});
 assert.deepEqual(f.calls,[['lock'],['flush'],['session.deleteMessage',{sessionId:'s',messageId:'m'}],['agent.disposeSession',{sessionId:'s'}]]);
 assert.equal(f.released(),1);
});
test('delete IPC refuses busy or undrained sessions without mutation',async()=>{
 for(const options of [{busy:true},{pending:1}]){
  const f=fixture(options);await assert.rejects(f.invoke({sessionId:'s',messageId:'m'}));
  assert.ok(!f.calls.some(([method])=>method.startsWith('session.')||method.startsWith('agent.')));assert.equal(f.released(),1);
 }
});
test('delete IPC failure preserves runtime and releases operation lock',async()=>{
 const f=fixture({fail:true});await assert.rejects(f.invoke({sessionId:'s',messageId:'m'}),/disk unavailable/);
 assert.ok(!f.calls.some(([method])=>method==='agent.disposeSession'));assert.equal(f.released(),1);
});
test('delete IPC validates identity and rejects native sessions',async()=>{
 for(const input of [{sessionId:'s',messageId:''},{sessionId:'native-pi:s',messageId:'m'}]){
  const f=fixture();await assert.rejects(f.invoke(input));assert.deepEqual(f.calls,[]);
 }
});
