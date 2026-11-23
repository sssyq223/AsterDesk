import assert from 'node:assert/strict';
import { register } from 'node:module';
import test from 'node:test';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { TranscriptEntryPreparation } = await import('../src/lib/transcript-page-layout.ts');
const sample = (extra = {}) => ({ loading:false, loadingOlder:false, eligible:true, canLoad:true, firstId:'a', scrollHeight:800, clientHeight:800, bodyHeight:800, width:900, inset:140, ...extra });

test('entry waits only for primary data, never for three prefill pages or stable geometry', () => {
 const p = new TranscriptEntryPreparation();
 assert.equal(p.step(sample({loading:true})), 'wait');
 for (const height of [480,800,1100]) {
  assert.equal(p.step(sample({clientHeight:height,bodyHeight:300,scrollHeight:height})), 'reveal');
  assert.equal(p.step(sample({loadingOlder:true,clientHeight:height})), 'reveal', 'a stalled older read cannot hold entry');
 }
 assert.equal(p.step(sample({clientHeight:0})), 'reveal', 'entry is not a geometry gate');
 assert.equal(p.step(sample({loading:true,eligible:false})), 'reveal', 'reader ownership wins');
});

test('short history never receives artificial top fill, even with more history available', async () => {
 const {readFileSync} = await import('node:fs');
 for (const path of ['../src/lib/transcript-page-layout.ts', '../src/features/chat/transcript/hooks/useTranscriptScroll.ts', '../src/styles/chat-shell.css']) {
  assert.doesNotMatch(readFileSync(new URL(path,import.meta.url),'utf8'), /--transcript-history-fill|alignTranscriptTail/);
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


test('assistant hidden-only history cannot make visible rows wait for more pages', async () => {
 const { assistantVisibleMessages } = await import('../src/lib/assistant-visible-messages.ts');
 const tail = {id:'visible-tail',role:'user',content:'hello'};
 const p = new TranscriptEntryPreparation();
 for (let i=0; i<4; i++) {
  const raw = [{id:`internal-${i}`,role:'user',content:'internal',sessionMessage:{}},tail];
  assert.deepEqual(assistantVisibleMessages(raw,true),[tail]);
  assert.equal(p.step(sample({firstId:raw[0].id})), 'reveal');
 }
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
  assert.match(rule, /line-height:\s*var\(--leading-git-graph\);/);
  const tokens = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');
  assert.match(tokens, /--leading-git-graph:\s*22px;/);
  assert.match(rule, /padding:\s*2px 0;/);
  assert.match(rule, /white-space:\s*nowrap;/);
  assert.match(rule, /overflow:\s*hidden;/);
  assert.match(rule, /text-overflow:\s*ellipsis;/);
});
