import assert from 'node:assert/strict';
import {readFileSync, mkdtempSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
const require=createRequire(import.meta.url);
function load(relative, customRequire=require){const exports={};new Function('require','exports',ts.transpileModule(readFileSync(new URL(relative,import.meta.url),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(customRequire,exports);return exports;}
const {createCompactionDiagnostics}=load('../electron/main/runtime/compaction-diagnostics.ts');
const env=(event,ts=1000,sessionId='s',parentToolCallId=undefined)=>({sessionId,turnId:'t',ts,event,parentToolCallId});
const status=(contextTokens=300000)=>({type:'status',status:{contextTokens,contextWindow:312000,contextGeneration:30}});
test('records original compaction failure, timing and metadata without streaming writes',()=>{
 const logs=[];const record=createCompactionDiagnostics({app:(...args)=>logs.push(args)});
 for(let i=0;i<100;i++)record(env(status()));
 record(env({type:'message_update',message:{content:'PRIVATE'}}));assert.equal(logs.length,0);
 record(env({type:'compaction_start',reason:'threshold',background:true,diagnostics:{historyEntries:10925,contextMessages:10925,checkpointAttached:false,boundaryFound:false,contextUnits:5070000,hardLimitUnits:290000,summary:'PRIVATE'}}));
 record(env({type:'compaction_end',reason:'threshold',ok:false,willRetry:false,tokensBefore:5070000,error:{code:'CONTEXT_COMPACTION_FAILED',message:'Compaction summary input exceeds the safe model budget'}},2100));
 assert.equal(logs[1][3].data.elapsedMs,1100);assert.equal(logs[1][3].data.background,true);assert.match(logs[1][3].data.failureMessage,/safe model budget/);
 assert.equal(logs[0][3].data.reconstruction.checkpointAttached,false);assert.equal(logs[0][3].data.contextUnits,300000);
 record(env(status(5070000)));record(env(status()));assert.equal(logs.length,3);assert.equal(logs[2][3].data.contextUnits,5070000);assert.ok(!JSON.stringify(logs).includes('PRIVATE'));
});
test('records installed checkpoint without copying summary and isolates sessions/delegates',()=>{
 const logs=[];const record=createCompactionDiagnostics({app:(...a)=>logs.push(a)});
 record(env(status(11),1,'s'));record(env(status(99),1,'other'));
 record(env({type:'compaction_start',reason:'manual'},2,'s','delegate'));
 assert.equal(logs[0][3].data.contextUnits,undefined);
 record(env({type:'compaction_start',reason:'manual'},2,'s'));
 record(env({type:'compaction_end',reason:'manual',ok:true,willRetry:false,mark:{id:'cp',throughMessageId:'m',generation:31,summaryTokens:4000,summarized:true,summary:'PRIVATE'}},3));
 const d=logs.at(-1)[3].data;assert.equal(d.checkpointId,'cp');assert.equal(d.installedGeneration,31);assert.equal(d.lastObserved.contextUnits,11);assert.ok(!JSON.stringify(logs).includes('PRIVATE'));
});
test('logging failures never propagate',()=>{const record=createCompactionDiagnostics({app(){throw Error('disk unavailable')}});assert.doesNotThrow(()=>record(env({type:'compaction_start',reason:'manual'})));assert.doesNotThrow(()=>record(env({type:'compaction_end',reason:'manual',ok:false,willRetry:false})));});
test('real logger persists info diagnostics and redacts credentials while preserving numeric budget',()=>{
 const {Logger}=load('../electron/main/logger.ts');const dir=mkdtempSync(join(process.env.PI_SCRATCH_DIR,'compaction-log-test-'));const record=createCompactionDiagnostics(new Logger(dir,'info',{mirrorConsole:false}));
 record(env({type:'compaction_start',reason:'manual'}));
 record(env({type:'compaction_end',reason:'manual',ok:false,willRetry:false,tokensBefore:5070000,error:{code:'CONTEXT_COMPACTION_FAILED',message:'failed api_key=supersecretvalue Bearer abcdefghijklmnop'}}));
 const text=readFileSync(join(dir,'logs/app/diagnostics.log'),'utf8');assert.ok(!text.includes('supersecretvalue'));assert.ok(!text.includes('abcdefghijklmnop'));const rows=text.trim().split('\n').map(JSON.parse);assert.equal(rows.length,2);assert.equal(rows[1].data.beforeUnits,5070000);assert.equal(rows[1].event,'context.compaction.end');
});
test('event persistence wires diagnostics before normal event handling',()=>{
 const seen=[];const {createEventPersistence}=load('../electron/main/runtime/event-persistence.ts',(id)=>id==='./compaction-diagnostics'?{createCompactionDiagnostics:()=>e=>seen.push(e)}:id==='@asterdesk/shared'?{ErrorCodes:{},IPC:{}}:id==='./pending-persistence'?load('../electron/main/runtime/pending-persistence.ts'):require(id));
 const persistence=createEventPersistence({activeTurns:new Map(),approvedExecutionIdsBySession:new Map(),logger:{}});const e=env({type:'compaction_start',reason:'manual'});persistence.persistAgentEvent(e);assert.equal(seen[0],e);
});
