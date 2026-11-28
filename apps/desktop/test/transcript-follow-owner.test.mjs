import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {submittedTurnPlacement,transcriptFollowPhase}=await import('../src/lib/transcript-scroll.ts');
const source=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
const ast=ts.createSourceFile('scroll.ts',source,ts.ScriptTarget.Latest,true);
function extract(name,deps){let expression;function visit(n){
 if(ts.isVariableDeclaration(n)&&n.name.getText(ast)===name)expression=n.initializer.arguments[0];
 if(ts.isBinaryExpression(n)&&n.left.getText(ast)===name)expression=n.right;
 ts.forEachChild(n,visit);
}visit(ast);assert.ok(expression,name);return compile(expression.getText(ast),deps);}
function compile(expression,deps){const code=ts.transpileModule('const run='+expression+';',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;return new Function(...Object.keys(deps),code+'return run;')(...Object.values(deps));}
function owner(overrides={}){const calls=[];const deps={paneVisible:true,readingWindow:false,dockHeightPendingRef:{current:null},scrollRef:{current:{}},contentRef:{current:null},layoutHeldRef:{current:false},transcriptHasLayout:()=>true,restoreDisclosureAnchor:()=>false,transcriptFollowPhase,userReleasedFollowRef:{current:false},submittedTurnActiveRef:{current:true},pinnedRef:{current:true},positionSubmittedTurn:()=>{calls.push('reserve');return false;},writeBottom:()=>calls.push('bottom'),...overrides};return {deps,calls,run:extract('automaticScrollRef.current',deps)};}
test('one owner prioritizes manual reading, then runway, then bottom follow',()=>{
 for(const pinned of [true,false])assert.equal(transcriptFollowPhase({manual:true,reserve:true,pinned}),'manual');
 assert.equal(transcriptFollowPhase({manual:false,reserve:true,pinned:true}),'reserve');
 assert.equal(transcriptFollowPhase({manual:false,reserve:false,pinned:true}),'follow');
});
test('late/missing user DOM must not let a stale pinned flag bypass runway',()=>{const h=owner();h.run();assert.deepEqual(h.calls,['reserve']);});
test('manual reading blocks both a reserve and stale pinned state',()=>{const h=owner();h.deps.userReleasedFollowRef.current=true;h.run();h.deps.submittedTurnActiveRef.current=false;h.run();assert.deepEqual(h.calls,[]);});
test('consumed reserve hands off once and cannot reopen on shrinking content',()=>{const h=owner();h.run();h.deps.submittedTurnActiveRef.current=false;h.run();h.run();assert.deepEqual(h.calls,['reserve','bottom','bottom']);});
test('hidden panes, search windows and held disclosures cannot auto-follow',()=>{
 for(const overrides of [{paneVisible:false},{readingWindow:true},{restoreDisclosureAnchor:()=>true},{transcriptHasLayout:()=>false}]){const h=owner(overrides);h.run();assert.deepEqual(h.calls,[]);}
});
test('a pane waiting for its own dock publication cannot auto-follow either',()=>{
 const h=owner({dockHeightPendingRef:{current:'session-a'}});h.run();
 assert.deepEqual(h.calls,[],'transitional geometry must not place or release the runway');
 h.deps.dockHeightPendingRef.current=null;h.run();assert.deepEqual(h.calls,['reserve']);
});
test('queued frames recheck ownership at execution rather than when queued',()=>{
 const h=owner();let frame;const schedule=extract('scheduleFollowScroll',{paneVisibleRef:{current:true},followFrameRef:{current:0},isDisclosureAnchorHeld:()=>false,requestAnimationFrame:f=>{frame=f;return 1;},followScrollNow:h.run});
 schedule();h.deps.userReleasedFollowRef.current=true;frame();assert.deepEqual(h.calls,[]);
});
test('readable viewport excludes composer plus safety gap, with a 20 percent top band',()=>{
 for(const inset of [0,160,280]){const p=submittedTurnPlacement({rowTop:1000,scrollHeight:1200,clientHeight:800,bottomInset:inset});assert.equal(1000-p.targetTop,(800-inset)*0.2);}
});
test('reserve reaches zero exactly when meaningful content reaches readable bottom',()=>{
 const inset=216,viewport=800,row=1000,readable=viewport-inset,target=row-readable*0.2;
 for(const delta of [-100,-1,0,1,100]){const tail=target+readable+delta;const p=submittedTurnPlacement({rowTop:row,scrollHeight:tail+inset+300,clientHeight:viewport,bottomInset:inset,currentRunway:300});assert.equal(p.runway,Math.ceil(Math.max(0,-delta)));}
});
test('reader input cancels automatic work even after the placement animation has finished',()=>{
 const active={current:true},manual={current:false},pinned={current:true};let canceled=0;
 const run=extract('markScrollGesture',{retainSubmittedReadingPosition:()=>false,readScrollInputContext:()=>({}),scrollRef:{current:{}},contentRef:{current:{}},isScrollGestureInput:()=>true,lastScrollGestureAtRef:{current:0},cancelBottomMotion:()=>canceled++,cancelFollowScroll:()=>canceled++,cancelSubmittedMotion:()=>canceled++,submittedTurnActiveRef:active,userReleasedFollowRef:manual,pinnedRef:pinned,refreshJumpVisibility:()=>{},releaseDisclosureAnchor:()=>{},settledHistoryAnchorRef:{current:null}});
 run({type:'wheel'});assert.equal(canceled,3);assert.equal(manual.current,true);assert.equal(active.current,false);assert.equal(pinned.current,false);
});
test('turn completion uses the common owner without resetting runway or manual reading',()=>{
 let effect;function visit(n){if(ts.isCallExpression(n)&&n.expression.getText(ast)==='useLayoutEffect'&&n.arguments[0]?.getText(ast).includes('const turnStarted ='))effect=n.arguments[0];ts.forEachChild(n,visit);}visit(ast);assert.ok(effect);
 const h=owner();compile(effect.getText(ast),{messages:[],presentingTurn:false,mountedFirstUserRef:{current:undefined},wasRunningRef:{current:true},queuedStartupRef:{current:{sessionId:'s1',messages:[],acceptingSubmission:true}},sessionId:'s1',sessionLoading:false,startingQueuedUserId:undefined,readingWindow:false,paneVisible:true,followScrollNow:h.run})();assert.deepEqual(h.calls,['reserve']);
});
