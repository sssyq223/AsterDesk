import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { TranscriptEntryPreparation, alignTranscriptTail } = await import('../src/lib/transcript-page-layout.ts');
const sample = (extra = {}) => ({ loading:false, loadingOlder:false, eligible:true, canLoad:true, firstId:'a', scrollHeight:800, clientHeight:800, bodyHeight:800, width:900, inset:140, ...extra });
const stable = (preparation, value, start=0) => {
 let result;
 for (let t=start;t<=start+320;t+=16) { result=preparation.step(value,t); if(result!=='wait')return result; }
 return result;
};
test('entry waits for data and the full older request before revealing filled content',()=>{
 const p=new TranscriptEntryPreparation();assert.equal(p.step(sample({loading:true}),0),'wait');
 assert.equal(stable(p,sample(),100),'load');
 assert.equal(p.step(sample({loadingOlder:true}),500),'wait');
 assert.equal(p.step(sample({firstId:'b',loadingOlder:true,scrollHeight:1700,bodyHeight:1700}),600),'wait');
 assert.equal(stable(p,sample({firstId:'b',scrollHeight:1700,bodyHeight:1700}),650),'reveal');
});
test('head deduplication and three-page cap prevent empty-page/retry loops',()=>{
 const p=new TranscriptEntryPreparation();assert.equal(stable(p,sample(),0),'load');
 assert.equal(stable(p,sample(),400),'reveal');
 const q=new TranscriptEntryPreparation();
 for(let i=0;i<3;i++)assert.equal(stable(q,sample({firstId:String(i)}),i*400),'load');
 assert.equal(stable(q,sample({firstId:'3'}),1200),'reveal');
});
test('height/dock changes reset stable reveal and the prefill budget waits for the active read',()=>{
 const p=new TranscriptEntryPreparation();p.step(sample(),0);
 assert.equal(p.step(sample({inset:180}),100),'wait');
 assert.equal(p.step(sample({inset:180}),140),'wait');
 assert.equal(p.step(sample({loadingOlder:true}),2400),'wait');
 assert.equal(p.step(sample({loadingOlder:true}),2500),'wait');
 assert.equal(stable(p,sample({loadingOlder:false}),2600),'reveal');
 assert.equal(new TranscriptEntryPreparation().step(sample({eligible:false}),0),'reveal');
});
test('short followed tail gets bounded top alignment that shrinks and never accumulates',()=>{
 let natural=560;let fill=0;const content={style:{getPropertyValue:()=>String(fill),setProperty:(_k,v)=>{fill=parseFloat(v)},removeProperty:()=>{fill=0}},getBoundingClientRect:()=>({height:natural+fill})};const el={clientHeight:800};
 alignTranscriptTail(el,content,true);assert.equal(fill,240);
 for(let i=0;i<100;i++)alignTranscriptTail(el,content,true);assert.equal(fill,240);
 natural=700;alignTranscriptTail(el,content,true);assert.equal(fill,100);
 natural=1600;alignTranscriptTail(el,content,true);assert.equal(fill,0);
 natural=0;alignTranscriptTail(el,content,true);assert.equal(fill,800);
});

test('complete short conversations never receive fake history fill and clear obsolete fill',()=>{
 for (const height of [480,800,1100]) {
  let fill=0;let natural=300;
  const content={style:{getPropertyValue:()=>String(fill),setProperty:(_k,v)=>{fill=parseFloat(v)},removeProperty:()=>{fill=0}},getBoundingClientRect:()=>({height:natural+fill})};
  const el={clientHeight:height};
  alignTranscriptTail(el,content,false);assert.equal(fill,0);
  natural+=40;alignTranscriptTail(el,content,false);assert.equal(fill,0,'short completion');
  alignTranscriptTail(el,content,true);assert.equal(fill,height-natural,'real history still aligns');
  alignTranscriptTail(el,content,false);assert.equal(fill,0,'history exhausted');
 }
});

test('production paging gate isolates entry preparation, answer runway and manual reading', async () => {
 const {readFileSync}=await import('node:fs');const ts=(await import('typescript')).default;
 const text=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
 const source=ts.createSourceFile('hook.ts',text,ts.ScriptTarget.Latest,true);let callback;
 function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(source)==='loadOlder')callback=node.initializer.arguments[0];ts.forEachChild(node,visit)}visit(source);
 const js=ts.transpileModule(`const fn=${callback.getText(source)};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const ref=current=>({current});let calls=0;
 const env={sessionId:'fixture',historyPageHead:'tail',scrollRef:ref({scrollHeight:800}),paneVisibleRef:ref(true),entryCoveringRef:ref(true),sessionLoading:false,hasMoreBefore:true,historyLoadRef:ref(null),onLoadOlder:()=>{calls++;return Promise.resolve()},messages:[{id:'tail'}],historyLastAttemptRef:ref(null),prependFirstIdRef:ref(undefined),prependHeightRef:ref(null),historyAnchorRef:ref(null),captureHistoryAnchor:()=>({messageId:'tail',offset:200}),setLoadingOlder:()=>{},submittedTurnActiveRef:ref(false),userReleasedFollowRef:ref(false)};
 const load=new Function(...Object.keys(env),js+'return fn;')(...Object.values(env));
 load();assert.equal(calls,0);load(true);load(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);
 env.entryCoveringRef.current=false;env.submittedTurnActiveRef.current=true;env.historyLastAttemptRef.current=null;load();assert.equal(calls,1);
 env.userReleasedFollowRef.current=true;load();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,2);
});


test('assistant hidden pages advance entry preparation without exposing internal messages', async () => {
 const { assistantVisibleMessages } = await import('../src/lib/assistant-visible-messages.ts');
 const tail = {id:'visible-tail',role:'user',content:'hello'};
 const p = new TranscriptEntryPreparation();
 for (let i=0; i<3; i++) {
  const raw = [{id:`internal-${i}`,role:'user',content:'internal',sessionMessage:{}},tail];
  const visible = assistantVisibleMessages(raw,true);
  assert.deepEqual(visible,[tail]);
  assert.equal(stable(p,sample({firstId:raw[0].id}),i*400),'load');
 }
 assert.equal(stable(p,sample({firstId:'internal-3'}),1200),'reveal','entry remains bounded');
});

test('assistant physical page changes bypass same-visible-head request deduplication', async () => {
 const {readFileSync}=await import('node:fs');const ts=(await import('typescript')).default;
 const text=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
 const source=ts.createSourceFile('hook.ts',text,ts.ScriptTarget.Latest,true);let callback;
 function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(source)==='loadOlder')callback=node.initializer.arguments[0];ts.forEachChild(node,visit)}visit(source);
 const js=ts.transpileModule(`const fn=${callback.getText(source)};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const ref=current=>({current});let calls=0;
 const env={sessionId:'fixture',historyPageHead:'internal-a',scrollRef:ref({scrollHeight:800}),paneVisibleRef:ref(true),entryCoveringRef:ref(true),sessionLoading:false,hasMoreBefore:true,historyLoadRef:ref(null),onLoadOlder:()=>{calls++;return Promise.resolve()},messages:[{id:'visible-tail'}],historyLastAttemptRef:ref(null),prependFirstIdRef:ref(undefined),prependHeightRef:ref(null),historyAnchorRef:ref(null),captureHistoryAnchor:()=>({messageId:'visible-tail',offset:200}),setLoadingOlder:()=>{},submittedTurnActiveRef:ref(false),userReleasedFollowRef:ref(false)};
 const make=()=>new Function(...Object.keys(env),js+'return fn;')(...Object.values(env));
 make()(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);
 make()(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1,'unchanged physical page is deduplicated');
 env.historyPageHead='internal-b';make()(true);await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,2,'hidden-only page must not stall next request');
 assert.equal(env.historyAnchorRef.current.messageId,'visible-tail','reading anchor remains visible');
 assert.equal(env.historyLastAttemptRef.current.firstId,'internal-b');
});

test('assistant facade passes physical progress to shared scrolling before projection', async () => {
 const {readFileSync}=await import('node:fs');
 const component=readFileSync(new URL('../src/features/chat/transcript/ChatTranscript.tsx',import.meta.url),'utf8');
 const hook=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
 assert.match(component,/messages=\{visibleMessages\} historyPageHead=\{props\.messages\[0\]\?\.id\}/);
 assert.match(hook,/firstId: historyPageHead, loadOlder/);
 assert.match(hook,/if \(historyPageHead === prependFirstIdRef\.current\) return/);
 assert.match(hook,/onLoadOlder, historyPageHead\]/);
});


test('history loading sentinel keeps the same box before, during and after a page read', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../src/styles/chat-shell.css', import.meta.url), 'utf8');
  const rule = css.match(/\.transcript-history-loading\s*\{([^}]+)\}/)?.[1];
  assert.ok(rule, 'production loading sentinel rule');
  assert.match(rule, /(?:^|[;\s])height:\s*26px;/);
  assert.match(rule, /min-height:\s*26px;/);
  assert.match(rule, /box-sizing:\s*border-box;/);
  assert.match(rule, /line-height:\s*22px;/);
  assert.match(rule, /padding:\s*2px 0;/);
  assert.match(rule, /white-space:\s*nowrap;/);
  assert.match(rule, /overflow:\s*hidden;/);
  assert.match(rule, /text-overflow:\s*ellipsis;/);
});


test('entry budget cannot reveal between a slow page request and its settled commit',()=>{
 const p=new TranscriptEntryPreparation();assert.equal(stable(p,sample()),'load');
 assert.equal(p.step(sample({loadingOlder:true}),2600),'wait');
 assert.equal(p.step(sample({firstId:'b',loadingOlder:true,bodyHeight:1800,scrollHeight:1800}),3100),'wait');
 assert.equal(p.step(sample({firstId:'b',bodyHeight:1800,scrollHeight:1800}),3116),'wait');
 assert.equal(stable(p,sample({firstId:'b',bodyHeight:1800,scrollHeight:1800}),3132),'reveal');
});
test('expired entry budget does not issue another page and releases after failure settles',()=>{
 const p=new TranscriptEntryPreparation();assert.equal(stable(p,sample()),'load');
 assert.equal(p.step(sample({loadingOlder:true}),2800),'wait');
 assert.equal(p.step(sample({loadingOlder:false}),2900),'wait');
 assert.equal(stable(p,sample({loadingOlder:false}),2916),'reveal');
 const q=new TranscriptEntryPreparation();assert.equal(stable(q,sample()),'load');
 assert.equal(q.step(sample({loadingOlder:true,eligible:false}),2800),'reveal');
});

test('changing geometry still has a bounded settle after a slow page completes',()=>{
 const p=new TranscriptEntryPreparation();assert.equal(stable(p,sample(),5000),'load');
 assert.equal(p.step(sample({loadingOlder:true}),8000),'wait');
 let result;
 for(let t=8016;t<=8624;t+=16){result=p.step(sample({firstId:'b',scrollHeight:1800+t,bodyHeight:1800+t}),t);if(result!=='wait')break;}
 assert.equal(result,'reveal');
});
