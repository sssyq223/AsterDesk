import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const rpcError = (errorCode, code = errorCode === 'AGENT_BUSY' ? 1008 : 1002) => Object.assign(Error(errorCode), {code,data:{errorCode},errorCode});
async function fixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'assistant-reset-'));
  t.after(() => rm(dir, {recursive:true,force:true}));
  const calls=[], receipts=new Map(); let rejection, lost, failGrant=false, gate, changes=0;
  const hostData={messages:['old chat'],settings:{assistantPersona:'custom',assistantTimeAwareness:false}};
  const host={async call(method,input){
    calls.push([method,input]);
    if(method==='session.assistant.restart') {
      if(gate) await gate;
      if(rejection) throw rejection;
      if(!receipts.has(input.requestId)) {
        receipts.set(input.requestId,{sessionId:'fresh',retiredSessionIds:['old']});
        hostData.messages=[];hostData.settings={assistantPersona:'',assistantTimeAwareness:true};
      }
      if(lost) {const error=lost;lost=undefined;throw error;}
      return receipts.get(input.requestId);
    }
    if(method==='session.create') return {session:{id:'old'}};
    if(method==='session.get') return {session:{id:input.id}};
    if(method==='session.assistant.register') return {};
    if(method==='session.list') return {sessions:[]};
    if(method==='projects.list') return {projects:[{path:dir}]};
    throw Error(method);
  }};
  const deps={dataDir:dir,host:()=>host,available:()=>true,changed(){changes++},log(){},collaboration:{
    async createDesktopTaskGrant(source,{taskId,projectPath}){if(failGrant)throw Error("grant unavailable");return {id:taskId,projectPath,sourceSessionId:source}},
    async dispatchTaskGrant(){throw Error('unexpected dispatch')},async cancelDesktopTask(){},async drain(){}
  }};
  let controller=createAssistantController(deps);await controller.open();
  return {dir,calls,receipts,hostData,get controller(){return controller},reload(){controller=createAssistantController(deps)},reject(v){rejection=v},failGrant(v){failGrant=v},lost(error=Error('lost response')){lost=error},gate(v){gate=v},
    input:{requestId:'task',sourceSessionId:'old',projectPath:dir,title:'Task',objective:'Work',acceptance:'Review'},
    restart:{requestId:randomUUID(),confirmed:true},get changes(){return changes},
    read: name=>readFile(join(dir,'assistant',name),'utf8').then(JSON.parse),
    write:(name,value)=>writeFile(join(dir,'assistant',name),JSON.stringify(value)),
  };
}

test('restart requires explicit confirmation and accepts no target/path fields',async t=>{
  const f=await fixture(t);
  for(const bad of [{...f.restart,confirmed:false},{...f.restart,sessionId:'worker'},{...f.restart,path:f.dir},{confirmed:true,requestId:'../escape'}]) await assert.rejects(f.controller.restart(bad));
  assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,0);
  assert.equal((await f.controller.snapshot()).primarySessionId,'old');
});

test('nonterminal tasks block before Host reset; cancellation must settle first',async t=>{
  const f=await fixture(t);await f.controller.create(f.input);
  await assert.rejects(f.controller.restart(f.restart),/完成或取消/);
  await f.controller.control({id:'task',action:'pause'});
  await assert.rejects(f.controller.restart(f.restart),/完成或取消/);
  await f.controller.control({id:'task',action:'cancel'});
  await assert.rejects(f.controller.restart(f.restart),/完成或取消/);
  await f.controller.tick();
  const result=await f.controller.restart(f.restart);assert.equal(result.sessionId,'fresh');
  assert.equal((await f.controller.snapshot()).tasks.length,0);
  assert.equal((await f.read('restart-backups/'+f.restart.requestId+'.json')).ledger.tasks[0].state,'cancelled');
  const controller=await f.read('controller.json');assert.deepEqual(controller.sessions,[{sessionId:'fresh'}]);assert.deepEqual(controller.registrations,[]);
});

test('proposals and reports reset but unrelated files and workers are never targeted; duplicate receipt preserves new tasks',async t=>{
  const f=await fixture(t);await writeFile(join(f.dir,'project-file'),'keep');await writeFile(join(f.dir,'memory'),'daily and long-term');
  await f.controller.proposeTask('old','proposal',{projectPath:f.dir,title:'Plan',objective:'Work',acceptance:'Review'});
  const result=await f.controller.restart(f.restart);
  assert.deepEqual(result,{sessionId:'fresh',retiredSessionIds:['old']});
  assert.deepEqual(f.calls.find(([m])=>m==='session.assistant.restart')[1],f.restart);
  const snapshot=await f.controller.snapshot();assert.equal(snapshot.primarySessionId,'fresh');assert.deepEqual(snapshot.proposals,[]);assert.deepEqual(snapshot.reports,[]);
  assert.equal(await readFile(join(f.dir,'project-file'),'utf8'),'keep');assert.equal(await readFile(join(f.dir,'memory'),'utf8'),'daily and long-term');
  assert.equal(f.calls.some(([m])=>/delete|memory\./.test(m)),false);
  await f.controller.create({...f.input,sourceSessionId:'fresh',requestId:'new'});
  f.reload();assert.deepEqual(await f.controller.restart(f.restart),result);assert.equal((await f.controller.snapshot()).tasks[0].id,'new');
  assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,1);
});

test('definite Host rejection durably disarms recovery; idle snapshot/tick/open preserve state and new chat/settings',async t=>{
  for(const error of [rpcError('AGENT_BUSY'),rpcError('INVALID_PARAMS'),Object.assign(Error('busy'),{errorCode:'AGENT_BUSY'})]) {
    const f=await fixture(t);
    await f.controller.create(f.input);await f.controller.control({id:'task',action:'cancel'});await f.controller.tick();
    await f.controller.proposeTask('old','proposal',{projectPath:f.dir,title:'Plan',objective:'Work',acceptance:'Review'});
    const before=await f.controller.snapshot(),state=await f.read('controller.json'),ledger=await f.read('tasks.json'),changes=f.changes;
    f.reject(error);await assert.rejects(f.controller.restart(f.restart),e=>e===error);
    assert.equal((await f.read('restart.json')).rejected,true);
    assert.equal(f.receipts.size,0);assert.equal(f.changes,changes);
    assert.deepEqual((await f.read('restart-backups/'+f.restart.requestId+'.json')).ledger,ledger);
    f.reject(undefined);
    f.hostData.messages.push('new chat after rejection');f.hostData.settings.assistantPersona='new preference';
    const hostData=structuredClone(f.hostData);
    for(const reload of [false,true]) {
      if(reload) f.reload();
      assert.deepEqual(JSON.parse(JSON.stringify(await f.controller.snapshot())),JSON.parse(JSON.stringify(before)));await f.controller.tick();
      assert.equal((await f.controller.open()).sessionId,'old');
      assert.deepEqual(await f.read('controller.json'),state);assert.deepEqual(await f.read('tasks.json'),ledger);
      assert.deepEqual(f.hostData,hostData);
      assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,1);
    }
    // Ordinary new work is allowed, but an explicit retry still honors task guards.
    await f.controller.create({...f.input,requestId:'new'});
    await assert.rejects(f.controller.restart(f.restart),/完成或取消/);
    assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,1);
    await f.controller.control({id:'new',action:'cancel'});await f.controller.tick();
    assert.equal((await f.controller.restart(f.restart)).sessionId,'fresh');
    assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,2);
    assert.ok(f.calls.filter(([m])=>m==='session.assistant.restart').every(([,p])=>p.requestId===f.restart.requestId));
    assert.equal((await f.read('restart-backups/'+f.restart.requestId+'.json')).ledger.tasks.length,2);
  }
});

test('lost Host response recovers before scheduler work after process restart',async t=>{
  const f=await fixture(t);f.lost();await assert.rejects(f.controller.restart(f.restart),/lost/);
  assert.equal(f.receipts.size,1);f.reload();await f.controller.tick();
  assert.equal((await f.controller.snapshot()).primarySessionId,'fresh');assert.equal((await f.read('restart.json')).completed,true);
  assert.equal(f.receipts.size,1);assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,2);
});

test('INTERNAL, numeric codes and free-text failures retain uncertain-outcome recovery',async t=>{
  for(const error of [rpcError('INTERNAL',1000),Object.assign(Error('AGENT_BUSY'),{code:1008}),Object.assign(Error('INVALID_PARAMS'),{code:1002})]) {
    const f=await fixture(t);f.lost(error);
    await assert.rejects(f.controller.restart(f.restart),e=>e===error);
    assert.equal((await f.read('restart.json')).rejected,undefined);
    await assert.rejects(f.controller.restart({...f.restart,requestId:randomUUID()}),/上一次/);
    f.reload();await f.controller.tick();
    assert.equal((await f.controller.snapshot()).primarySessionId,'fresh');
    assert.equal(f.receipts.size,1);assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,2);
  }
});

test('malformed or mismatched Host receipts never clear local data and retain recovery',async t=>{
  for(const receipt of [null,{}, {sessionId:'fresh',retiredSessionIds:[]}, {sessionId:'old',retiredSessionIds:['old']}, {sessionId:'fresh',retiredSessionIds:[42]}]) {
    const f=await fixture(t);await f.controller.create(f.input);await f.controller.control({id:'task',action:'cancel'});await f.controller.tick();
    const state=await f.read('controller.json'),ledger=await f.read('tasks.json');
    f.receipts.set(f.restart.requestId,receipt);
    await assert.rejects(f.controller.restart(f.restart),/回执不匹配/);
    assert.deepEqual(await f.read('controller.json'),state);assert.deepEqual(await f.read('tasks.json'),ledger);
    assert.equal((await f.read('restart.json')).rejected,undefined);
    f.receipts.set(f.restart.requestId,{sessionId:'fresh',retiredSessionIds:['old']});f.reload();await f.controller.tick();
    assert.equal((await f.controller.snapshot()).primarySessionId,'fresh');
  }
});

test('partial local commits recover from receipt without another Host reset',async t=>{
  for(const stage of ['receipt','ledger','controller']) {
    const f=await fixture(t);await f.controller.create(f.input);await f.controller.control({id:'task',action:'cancel'});await f.controller.tick();
    await f.controller.restart(f.restart);
    const intent=await f.read('restart.json'),backup=await f.read('restart-backups/'+f.restart.requestId+'.json');delete intent.completed;
    await f.write('restart.json',intent);
    if(stage!=='controller') await f.write('controller.json',backup.controller);
    if(stage==='receipt') await f.write('tasks.json',backup.ledger);
    f.reload();await f.controller.tick();
    assert.equal((await f.controller.snapshot()).primarySessionId,'fresh');assert.deepEqual((await f.read('tasks.json')).tasks,[]);
    assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,1);
  }
});

test('invalid and stale intents fail closed without clearing new data or dispatching',async t=>{
  const f=await fixture(t);await f.controller.restart(f.restart);
  const intent=await f.read('restart.json');delete intent.completed;
  await f.controller.create({...f.input,sourceSessionId:'fresh',requestId:'new'});
  await f.write('restart.json',intent);const before=await readFile(join(f.dir,'assistant','tasks.json'),'utf8');
  f.reload();await assert.rejects(f.controller.tick(),/完成或取消|过期/);assert.equal(await readFile(join(f.dir,'assistant','tasks.json'),'utf8'),before);
  await f.write('restart.json',{version:1,requestId:'../../outside',confirmed:true});f.reload();await assert.rejects(f.controller.tick(),/无效/);
  assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,1);
});

test('restart fences tick, open and registrations; a task admitted after reset is not cleared by retry',async t=>{
  const f=await fixture(t);let release;f.gate(new Promise(resolve=>{release=resolve}));
  const restarting=f.controller.restart(f.restart);
  while(!f.calls.some(([m])=>m==='session.assistant.restart')) await new Promise(r=>setImmediate(r));
  const tick=f.controller.tick(),open=f.controller.open();
  const old=f.controller.create(f.input);const oldRejected=assert.rejects(old,/个人助手会话/);
  const fresh=f.controller.create({...f.input,sourceSessionId:'fresh',requestId:'after'});
  release();await restarting;await tick;assert.equal((await open).sessionId,'fresh');await oldRejected;await fresh;
  await f.controller.restart(f.restart);assert.equal((await f.controller.snapshot()).tasks[0].id,'after');
});


test('pending registration and orphan nonterminal ledger entries also block reset',async t=>{
  const f=await fixture(t);f.failGrant(true);await f.controller.create(f.input);
  await assert.rejects(f.controller.restart(f.restart),/待登记任务/);
  assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,0);
  await f.controller.control({id:'task',action:'cancel'});f.failGrant(false);
  await f.controller.create({...f.input,requestId:'orphan'});
  const state=await f.read('controller.json');state.registrations=[];state.sessions=[];delete state.primarySessionId;await f.write('controller.json',state);f.reload();
  await assert.rejects(f.controller.restart(f.restart),/完成或取消/);
  assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,0);
});

test('completed durable intent remains idempotent even if the secondary receipt file is unavailable',async t=>{
  const f=await fixture(t);const result=await f.controller.restart(f.restart);
  await rm(join(f.dir,'assistant','restart-receipts',f.restart.requestId+'.json'));
  f.reload();assert.deepEqual(await f.controller.restart(f.restart),result);
  assert.equal(f.calls.filter(([m])=>m==='session.assistant.restart').length,1);
});
