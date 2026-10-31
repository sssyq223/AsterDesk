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
test('height/dock changes reset stable reveal and slow requests have a bounded veil',()=>{
 const p=new TranscriptEntryPreparation();p.step(sample(),0);
 assert.equal(p.step(sample({inset:180}),100),'wait');
 assert.equal(p.step(sample({inset:180}),140),'wait');
 assert.equal(p.step(sample({loadingOlder:true}),2400),'wait');
 assert.equal(p.step(sample({loadingOlder:true}),2500),'reveal');
 assert.equal(new TranscriptEntryPreparation().step(sample({eligible:false}),0),'reveal');
});
test('short followed tail gets bounded top alignment that shrinks and never accumulates',()=>{
 let natural=560;let fill=0;const content={style:{getPropertyValue:()=>String(fill),setProperty:(_k,v)=>{fill=parseFloat(v)},removeProperty:()=>{fill=0}},getBoundingClientRect:()=>({height:natural+fill})};const el={clientHeight:800};
 alignTranscriptTail(el,content);assert.equal(fill,240);
 for(let i=0;i<100;i++)alignTranscriptTail(el,content);assert.equal(fill,240);
 natural=700;alignTranscriptTail(el,content);assert.equal(fill,100);
 natural=1600;alignTranscriptTail(el,content);assert.equal(fill,0);
 natural=0;alignTranscriptTail(el,content);assert.equal(fill,800);
});

test('production paging gate isolates entry preparation, answer runway and manual reading', async () => {
 const {readFileSync}=await import('node:fs');const ts=(await import('typescript')).default;
 const text=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
 const source=ts.createSourceFile('hook.ts',text,ts.ScriptTarget.Latest,true);let callback;
 function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(source)==='loadOlder')callback=node.initializer.arguments[0];ts.forEachChild(node,visit)}visit(source);
 const js=ts.transpileModule(`const fn=${callback.getText(source)};`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 const ref=current=>({current});let calls=0;
 const env={sessionId:'fixture',scrollRef:ref({scrollHeight:800}),paneVisibleRef:ref(true),entryCoveringRef:ref(true),sessionLoading:false,hasMoreBefore:true,historyLoadRef:ref(null),onLoadOlder:()=>{calls++;return Promise.resolve()},messages:[{id:'tail'}],historyLastAttemptRef:ref(null),prependFirstIdRef:ref(undefined),prependHeightRef:ref(null),historyAnchorRef:ref(null),captureHistoryAnchor:()=>({messageId:'tail',offset:200}),setLoadingOlder:()=>{},submittedTurnActiveRef:ref(false),userReleasedFollowRef:ref(false)};
 const load=new Function(...Object.keys(env),js+'return fn;')(...Object.values(env));
 load();assert.equal(calls,0);load(true);load(true);await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,1);
 env.entryCoveringRef.current=false;env.submittedTurnActiveRef.current=true;env.historyLastAttemptRef.current=null;load();assert.equal(calls,1);
 env.userReleasedFollowRef.current=true;load();await new Promise(resolve=>setImmediate(resolve));assert.equal(calls,2);
});
