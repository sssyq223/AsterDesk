import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, mkdir, rm, access } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { register } from 'node:module';
register(new URL('../helpers/ts-import-hooks.mjs',import.meta.url));
const { createAssistantController }=await import('../../electron/main/services/assistant-controller.ts');
const { PROTOCOL_VERSION }=await import('../../../../packages/shared/src/protocol.ts');
const root=fileURLToPath(new URL('../../../../',import.meta.url));
const binary=process.env.ASTERDESK_HOST_TEST_BINARY || resolve(root,'target/release/asterdesk-host-core'+(process.platform==='win32'?'.exe':''));
if(!process.env.PI_SCRATCH_DIR)throw Error('PI_SCRATCH_DIR required');
await access(binary);
const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR,'assistant-real-host-'));
const project=join(dir,'project'),profile=join(dir,'profile');await mkdir(project);
function startHost(){
 const child=spawn(binary,[],{env:{...process.env,ASTERDESK_DATA_DIR:profile},stdio:['pipe','pipe','pipe'],windowsHide:true});
 const pending=new Map();let id=0,stderr='';child.stderr.on('data',d=>{stderr=(stderr+d).slice(-4000)});
 const fail=error=>{for(const p of pending.values()){clearTimeout(p.timer);p.reject(error)}pending.clear()};
 child.on('error',fail);child.on('exit',code=>fail(Error('Host exited '+code+' '+stderr)));
 const lines=createInterface({input:child.stdout});lines.on('line',line=>{try{const msg=JSON.parse(line),p=pending.get(msg.id);if(!p)return;pending.delete(msg.id);clearTimeout(p.timer);msg.error?p.reject(Object.assign(Error(msg.error.message),{rpc:msg.error})):p.resolve(msg.result)}catch(error){fail(error)}});
 return {call(method,params={}){return new Promise((resolve,reject)=>{const key=++id,timer=setTimeout(()=>{pending.delete(key);reject(Error('Timed out: '+method+' '+stderr))},20000);pending.set(key,{resolve,reject,timer});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:key,method,params})+'\n')})},async stop(){if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill();await exited}lines.close()}};
}
let host=startHost(),controller;
const deps={dataDir:profile,host:()=>host,available:()=>true,changed(){},log(error){throw error},collaboration:{async createDesktopTaskGrant(){throw Error('Unexpected grant')},async dispatchTaskGrant(){throw Error('Unexpected dispatch')},async cancelDesktopTask(){throw Error('Unexpected cancel')},async drain(){}}};
try{
 await host.call('app.handshake',{protocolVersion:PROTOCOL_VERSION});
 await host.call('projects.create',{path:project});
 controller=createAssistantController(deps);
 const first=await controller.open(project);assert.ok(first.sessionId);
 const second=await controller.open(project);assert.equal(second.sessionId,first.sessionId);
 const session=await host.call('session.get',{id:first.sessionId,messageLimit:1,contentLimit:1});assert.equal(session.session.id,first.sessionId);
 const list=await host.call('session.list');assert.equal(list.sessions.filter(s=>s.id===first.sessionId).length,1);
 await assert.rejects(host.call('tools.execute',{sessionId:first.sessionId,toolCallId:'blocked',toolName:'Bash',mode:'agent',args:{command:'echo should-not-run'}}),e=>e.rpc?.data?.errorCode==='PERMISSION_DENIED');
 await controller.stop();await host.stop();host=startHost();await host.call('app.handshake',{protocolVersion:PROTOCOL_VERSION});controller=createAssistantController(deps);
 assert.equal((await controller.open(project)).sessionId,first.sessionId);
 assert.equal((await controller.snapshot()).sessions.length,1);
 console.log('PASS: real Host project lookup -> assistant creation -> durable identity -> reopen/restart reuse; execution denied');
}finally{await controller?.stop();await host.stop();await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})}
