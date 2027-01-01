import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require=createRequire(import.meta.url);
const ts=require('typescript');
function load(file, dependencies={}) {
 const source=fs.readFileSync(new URL(file,import.meta.url),'utf8');
 const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const m={exports:{}};new Function('require','module','exports',js)((name)=>dependencies[name]??require(name),m,m.exports);return m.exports;
}
const instructionReview=load('../src/lib/tool-instruction-review.ts');
const presentation=load('../src/lib/tool-presentation.ts',{'./tool-instruction-review':instructionReview,'./tool-display':{},'./workspace-review':{}});
const {memoryToolDisplay:display}=load('../src/lib/memory-tool-display.ts',{'./tool-presentation':presentation});
const locale=load('../../../packages/i18n/src/locales/zh-CN/index.ts');
const root=locale.default??locale.zhCN??Object.values(locale)[0];
function t(key,args={}) {let value=key.split('.').reduce((v,k)=>v?.[k],root);assert.equal(typeof value,'string',key);return value.replace(/{{(\w+)}}/g,(_,k)=>args[k]??'');}
const base={id:'test',role:'tool',content:'',createdAt:'2026-10-23T12:00:00Z',toolStatus:'success',toolName:'memory_get',toolArgs:{id:'secret-record-id'}};
test('reads a dated record without exposing its ID or partition path',()=>{
 const value=display({...base,toolResult:{details:{id:'secret-record-id',scope:'daily',scopeKey:JSON.stringify(['C:/private-project','2026-10-20']),title:'照片整理'}}},t);
 assert.equal(value.label,'已读取日期记忆');assert.equal(value.summary,'2026-10-20 · 照片整理');assert.ok(!JSON.stringify(value).includes('secret-record-id'));assert.ok(!JSON.stringify(value).includes('private-project'));
});
test('ID-only running reads never invent scope or date',()=>{assert.deepEqual(display({...base,toolStatus:'running'},t),{label:'正在读取记忆',summary:''});});
test('running daily writes show explicit date and title',()=>{assert.deepEqual(display({...base,toolName:'memory_save',toolStatus:'running',toolArgs:{scope:'daily',date:'2026-10-23',title:'今日安排'}},t),{label:'正在写入日期记忆',summary:'2026-10-23 · 今日安排'});});
test('global candidates say awaiting confirmation, not saved',()=>{const value=display({...base,toolName:'memory_save',toolArgs:{scope:'global'},toolResult:{details:{status:'pending_confirmation',candidate:{scope:'global',title:'回复偏好'}}}},t);assert.equal(value.label,'长期用户记忆 · 待确认');assert.equal(value.summary,'回复偏好');});
test('failed writes are not labelled successful',()=>{assert.equal(display({...base,toolName:'memory_save',toolStatus:'error',toolArgs:{scope:'project'}},t).label,'写入项目记忆');});
test('legacy string results and nonmemory tools remain supported',()=>{assert.equal(display({...base,toolResult:JSON.stringify({scope:'global',title:'偏好'})},t).label,'已读取长期用户记忆');assert.equal(display({...base,toolName:'Read'},t),null);});
test('directory listing does not expose raw args',()=>{assert.deepEqual(display({...base,toolName:'memory_list',toolArgs:{offset:4,view:'directory'}},t),{label:'已浏览记忆',summary:''});});

test('running updates become scoped completion labels only after the result arrives',()=>{
 const running={...base,toolName:'memory_update',toolStatus:'running',toolArgs:{id:'secret-record-id',content:'Updated handoff'}};
 assert.deepEqual(display(running,t),{label:'正在更新记忆',summary:''});
 const completed={...running,toolStatus:'success',toolResult:{details:{scope:'daily',title:'今日进展'}}};
 assert.equal(display(completed,t).label,'已更新日期记忆');
 assert.equal(display({...running,toolStatus:'error'},t).label,'更新记忆');
});