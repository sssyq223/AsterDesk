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
 const content={style:{setProperty:(_,v)=>reserve=parseFloat(v)},querySelector:()=>({getBoundingClientRect:()=>({top:1000-el.scrollTop})})};
 const deps={paneVisible:true,userReleasedFollowRef:manual,submittedTurnActiveRef:active,scrollRef:{current:el},contentRef:{current:content},messages:[{role:'user',id:'u'}],transcriptHasLayout:()=>true,CSS:{escape:x=>x},submittedTurnPlacement,getComputedStyle:()=>({paddingBottom:String(inset+reserve)}),submittedTurnRunwayRef:runway,submittedMotionRef:motion,submittedMotionStartedRef:{current:false},pinnedRef:{current:false},setShowJump:()=>{},clearSubmittedTurnRunway:()=>{motion.current?.cancel();motion.current=null;active.current=false;reserve=0;runway.current=0;},writeBottom:()=>{bottom++;el.scrollTo({top:el.scrollHeight-el.clientHeight});},lastScrollTopRef:{current:0},lastLaidOutScrollTopRef:{current:0},window:{matchMedia:()=>({matches:false})},animateSubmittedScroll:opts=>animateSubmittedScroll({...opts,requestFrame:f=>{frames.set(++frameId,f);return frameId;},cancelFrame:id=>frames.delete(id)})};
 return {deps,run:position(deps),el,writes,active,manual,motion,frame(t){const work=[...frames.values()];frames.clear();work.forEach(f=>f(t));},setTail:v=>tail=v,setInset:v=>inset=v,get reserve(){return reserve;},get bottom(){return bottom;}};
}
test('actual hook holds the prompt then hands off at composer edge without a second jump',()=>{
 const h=harness();h.run();h.frame(0);h.frame(220);const anchor=h.el.scrollTop;assert.equal(anchor,883.2);assert.equal(h.bottom,0);
 for(const tail of [1260,1360,1466.2]){h.setTail(tail);h.run();assert.equal(h.el.scrollTop,anchor);assert.equal(h.active.current,true);assert.equal(h.bottom,0);}
 h.setTail(1467.2);h.run();assert.equal(h.reserve,0);assert.equal(h.active.current,false);assert.ok(Math.abs(h.el.scrollTop-anchor)<0.01);assert.equal(h.bottom,1);
 h.setTail(1300);assert.equal(h.run(),false,'a collapsed status row cannot reopen consumed runway');
});
test('input takes over during motion; even a queued frame cannot write afterward',()=>{
 const h=harness();h.run();h.frame(0);h.frame(90);const before=h.writes.length;h.manual.current=true;h.active.current=false;h.frame(220);assert.equal(h.writes.length,before);assert.equal(h.bottom,0);
});
test('composer resize uses readable height without counting the reserve as occlusion',()=>{
 const h=harness();h.run();h.frame(0);h.frame(220);h.setInset(300);h.run();assert.equal(h.el.scrollTop,900);h.run();assert.equal(h.el.scrollTop,900,'repeated measurements must not drift');assert.equal(h.bottom,0);
});
test('a steering prompt can anchor the reserve instead of only the older prompt',()=>{
  // Ctrl+Enter appends a guidance prompt while a turn streams. The anchor
  // lookup must be able to select that steering prompt; excluding it kept the
  // reserve on the previous prompt and appended the new one below the fold.
  const text = readFileSync(
    new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts', import.meta.url),
    'utf8',
  );
  const anchorLines = text
    .split(/\r?\n/)
    .filter((line) => line.includes('message.role === "user"'));
  assert.ok(anchorLines.length >= 1, 'the placement looks up a user anchor');
  for (const line of anchorLines) {
    assert.ok(
      !line.includes('steering'),
      'a steering prompt is a legitimate anchor; filtering it out hid the new prompt',
    );
  }
});

test('growth during the reserve re-runs the placement so the hand-off can happen',()=>{
  // The observer used to call only followScrollNow(), which is a no-op while the
  // reserve phase keeps pinned=false, so the reserve never reached zero and the
  // answer grew below the composer until the reader pressed the jump arrow.
  const text = readFileSync(
    new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts', import.meta.url),
    'utf8',
  );
  const observer = text.slice(text.indexOf('new ResizeObserver'));
  assert.ok(
    observer.includes('positionSubmittedTurn();'),
    'growth has to re-evaluate the reserve, not just follow',
  );
});
