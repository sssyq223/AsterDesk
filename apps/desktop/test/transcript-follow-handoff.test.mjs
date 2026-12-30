import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {submittedTurnPlacement}=await import('../src/lib/transcript-scroll.ts');
const {animateSubmittedScroll}=await import('../src/lib/submitted-turn-scroll.ts');
const source=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
const ast=ts.createSourceFile('scroll.ts',source,ts.ScriptTarget.Latest,true);
function position(deps){let expr;function visit(n){if(ts.isVariableDeclaration(n)&&n.name.getText(ast)==='positionSubmittedTurn')expr=n.initializer.arguments[0].getText(ast);ts.forEachChild(n,visit);}visit(ast);const code=ts.transpileModule('const run='+expr+';',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;return new Function(...Object.keys(deps),code+'return run;')(...Object.values(deps));}
function harness(){let tail=1200,reserve=0,inset=216,bottom=0,frameId=0;const frames=new Map();const active={current:true},manual={current:false},motion={current:null},runway={current:0};const writes=[];
 const el={scrollTop:616,clientHeight:800,get scrollHeight(){return tail+inset+reserve;},getBoundingClientRect:()=>({top:0}),scrollTo({top}){this.scrollTop=Math.min(Math.max(0,top),this.scrollHeight-this.clientHeight);writes.push(this.scrollTop);}};
 const rows = [0, 1000, 1400].map(top => ({ getBoundingClientRect: () => ({ top: top - el.scrollTop }) }));
 const content={
  style:{paddingTop:'',removeProperty:()=>{},setProperty:(_,v)=>reserve=parseFloat(v)},
  getBoundingClientRect:()=>({height:tail+inset+reserve,bottom:tail+inset+reserve-el.scrollTop}),
  querySelector:sel=>rows[sel.includes('"s"')?2:1],
  querySelectorAll:()=>deps.messages.length>1?rows:rows.slice(0,2),
 };
 const deps={paneVisible:true, disableSubmittedRunway: false,userReleasedFollowRef:manual,submittedTurnActiveRef:active,scrollRef:{current:el},contentRef:{current:content},messages:[{role:'user',id:'u'}],transcriptHasLayout:()=>true,CSS:{escape:x=>x},submittedTurnPlacement,getComputedStyle:()=>({paddingBottom:String(inset+reserve)}),submittedTurnRunwayRef:runway,submittedTurnAnchorOffsetRef:{current:undefined},submittedMotionRef:motion,submittedMotionStartedRef:{current:false},pinnedRef:{current:false},setShowJump:()=>{},clearSubmittedTurnRunway:()=>{motion.current?.cancel();motion.current=null;active.current=false;reserve=0;runway.current=0;},scrollToBottom:()=>{bottom++;el.scrollTo({top:el.scrollHeight-el.clientHeight});},lastScrollTopRef:{current:0},lastLaidOutScrollTopRef:{current:0},window:{matchMedia:()=>({matches:false})},animateSubmittedScroll:opts=>animateSubmittedScroll({...opts,requestFrame:f=>{frames.set(++frameId,f);return frameId;},cancelFrame:id=>frames.delete(id)})};
 deps.submittedTopSpaceRef={current:null};
 deps.submittedTurnReadingPositionRef={current:false};
 return {deps,run:position(deps),el,writes,active,manual,motion,frame(t){const work=[...frames.values()];frames.clear();work.forEach(f=>f(t));},setTail:v=>tail=v,setInset:v=>inset=v,get reserve(){return reserve;},get bottom(){return bottom;}};
}
test('actual hook holds the prompt then hands off at composer edge without a second jump',()=>{
 const h=harness();h.run();h.frame(0);h.frame(500);const anchor=h.el.scrollTop;assert.equal(anchor,883.2);assert.equal(h.bottom,0);
 for(const tail of [1260,1360,1466.2]){h.setTail(tail);h.run();assert.equal(h.el.scrollTop,anchor);assert.equal(h.active.current,true);assert.equal(h.bottom,0);}
 h.setTail(1467.2);h.run();assert.equal(h.reserve,0);assert.equal(h.active.current,false);assert.ok(Math.abs(h.el.scrollTop-anchor)<0.01);assert.equal(h.bottom,1);
 h.setTail(1300);assert.equal(h.run(),false,'a collapsed status row cannot reopen consumed runway');
});
test('input takes over during motion; even a queued frame cannot write afterward',()=>{
 const h=harness();h.run();h.frame(0);h.frame(90);const before=h.writes.length;h.manual.current=true;h.active.current=false;h.frame(220);assert.equal(h.writes.length,before);assert.equal(h.bottom,0);
});
test('composer resize consumes reserve without moving the initial reading anchor',()=>{
 const h=harness();h.run();h.frame(0);h.frame(500);h.setInset(300);h.run();assert.equal(h.el.scrollTop,883.2);h.run();assert.equal(h.el.scrollTop,883.2,'repeated measurements must not drift');assert.equal(h.bottom,0);
});
test('a steering prompt never re-anchors the reserve, so streaming never jumps',()=>{
  // Ctrl+Enter appends a guidance prompt mid-turn. It renders inline at its own
  // chronological position and must not become the placement anchor: doing so
  // moved the viewport down to the guidance row and rebuilt the canvas under it.
  const h = harness();
  h.run();
  h.frame(0);
  h.frame(500);
  const anchor = h.el.scrollTop;
  assert.equal(anchor, 883.2);
  h.deps.messages.push({role: 'user', id: 's', steering: true});
  h.run();
  assert.equal(h.el.scrollTop, anchor, 'guidance must not move the viewport');
  assert.equal(h.active.current, true, 'the reserve still owns the view while streaming');
});

test('resize observation routes through the common owner without a second placement',()=>{
  const observer = source.slice(source.indexOf('new ResizeObserver'), source.indexOf('// Streaming tokens are deferred'));
  assert.ok(observer.includes('followScrollNow();'));
  assert.ok(!observer.includes('positionSubmittedTurn();'));
});

test('a late optimistic user row gets its own reading anchor, not the previous prompt target',()=>{
 const h=harness();h.run();h.frame(0);h.frame(500);
 h.deps.messages.push({role:'user',id:'s'});h.setTail(1500);h.run();
 assert.equal(h.el.scrollTop,1283.2);
 assert.equal(h.active.current,true);
 assert.equal(h.bottom,0);
});
