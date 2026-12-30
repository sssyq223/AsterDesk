import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {register} from 'node:module';
import test from 'node:test';
import ts from 'typescript';
register(new URL('./helpers/ts-import-hooks.mjs',import.meta.url));
const {animateSubmittedScroll}=await import('../src/lib/submitted-turn-scroll.ts');
const {submittedTurnPlacement}=await import('../src/lib/transcript-scroll.ts');
function clock(){let id=0;const jobs=new Map();return {requestFrame:f=>{jobs.set(++id,f);return id;},cancelFrame:i=>jobs.delete(i),frame:t=>{const pending=[...jobs.values()];jobs.clear();pending.forEach(f=>f(t));},get pending(){return jobs.size;}};}

test('initial placement travels through intermediate positions rather than a one-frame jump',()=>{
 const c=clock(),positions=[];let done=0;
 animateSubmittedScroll({from:100,to:700,write:x=>positions.push(x),complete:()=>done++,...c});
 assert.deepEqual(positions,[]);
 for(const time of [0,16,64,128,250,400,500])c.frame(time);
 assert.ok(positions[1]-100 < 30, "first moving frame should ease in");
 assert.ok(positions.every((p,i)=>!i || p>=positions[i-1] && p<=700));
 assert.equal(positions[0],100);assert.equal(positions.at(-1),700);
 assert.ok(positions[1]>100&&positions[1]<700);assert.ok(positions[2]>positions[1]&&positions[2]<700);
 assert.equal(done,1);assert.equal(c.pending,0);
});
test('stream updates retarget the existing animation without resetting its deadline',()=>{
 const c=clock(),positions=[];let done=0;
 const motion=animateSubmittedScroll({from:100,to:700,write:x=>positions.push(x),complete:()=>done++,...c});
 c.frame(0);c.frame(110);
 const painted=positions.at(-1);
 motion.updateTarget(730);c.frame(110);
 assert.equal(positions.at(-1),painted,"a new target must not move an already-painted frame");
 c.frame(165);c.frame(500);
 assert.equal(positions.at(-1),730);assert.equal(done,1);assert.equal(c.pending,0);
});
test('user cancellation stops all subsequent frames and never completes the old placement',()=>{
 const c=clock(),positions=[];let done=0;
 const motion=animateSubmittedScroll({from:0,to:800,write:x=>positions.push(x),complete:()=>done++,...c});
 c.frame(0);c.frame(60);const count=positions.length;motion.cancel();motion.updateTarget(900);c.frame(220);
 assert.equal(positions.length,count);assert.equal(done,0);assert.equal(c.pending,0);
});
test('reduced motion and negligible distances settle immediately without scheduling frames',()=>{
 for(const options of [{from:0,to:700,reducedMotion:true},{from:0,to:0.5},{from:0,to:700,duration:0}]){
 const c=clock(),positions=[];let done=0;animateSubmittedScroll({...options,write:x=>positions.push(x),complete:()=>done++,...c});
 assert.deepEqual(positions,[options.to]);assert.equal(done,1);assert.equal(c.pending,0);
 }
});

const source=readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts',import.meta.url),'utf8');
const ast=ts.createSourceFile('scroll.ts',source,ts.ScriptTarget.Latest,true);
function callback(name,deps){let init;function visit(node){if(ts.isVariableDeclaration(node)&&node.name.getText(ast)===name)init=node.initializer;ts.forEachChild(node,visit);}visit(ast);assert.ok(init,name);
 const expression=init.arguments[0].getText(ast);const compiled=ts.transpileModule('const run='+expression+';',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 return new Function(...Object.keys(deps),compiled+'return run;')(...Object.values(deps));
}
test('queued follow callbacks respect reserve ownership even if pinned was set by an old scroll event',()=>{
 const c=clock();let bottom=0,protectedCalls=0;
 const active={current:true},frame={current:0};
 const schedule=callback('scheduleFollowScroll',{
 paneVisibleRef:{current:true},pinnedRef:{current:true},followFrameRef:frame,isDisclosureAnchorHeld:()=>false,
 followScrollNow:()=>{if(active.current)protectedCalls++;else bottom++;},requestAnimationFrame:c.requestFrame,
 });
 schedule();c.frame(0);assert.equal(protectedCalls,1);assert.equal(bottom,0,'artificial bottom must not bypass the reserve');
 active.current=false;schedule();c.frame(16);assert.equal(bottom,1);
});
test('programmatic reserve animation cannot repin or trigger historical pagination',()=>{
 let writes=0;
 const el={scrollTop:200};const last={current:0},laid={current:0};
 const handler=callback('handleScroll',{
 transcriptHasLayout:()=>true,userReleasedFollowRef:{current:false},scrollRef:{current:el},historyLoadRef:{current:null},messages:[],contentRef:{current:null},
 TRANSCRIPT_JUMP_THRESHOLD_PX:24,meaningfulDistanceFromBottom:()=>0,isRecentScrollGesture:()=>false,lastScrollGestureAtRef:{current:0},
 submittedTurnActiveRef:{current:true},lastScrollTopRef:last,lastLaidOutScrollTopRef:laid,
 paneVisibleRef:{current:true},pinnedRef:{current:false},isHistoryRevealPosition:()=>true,reachTop:()=>writes++,
 });
 handler();assert.equal(writes,0);assert.equal(last.current,200);assert.equal(laid.current,200);
});
test('reserve is consumed without moving the anchor until the answer fills the viewport',()=>{
 const initial=submittedTurnPlacement({rowTop:1000,scrollHeight:1200,clientHeight:800});
 let height=1200+initial.runway,reserve=initial.runway;
 for(let i=0;i<4;i++){
 height+=60;const next=submittedTurnPlacement({rowTop:1000,scrollHeight:height,clientHeight:800,currentRunway:reserve});
 assert.equal(next.targetTop,initial.targetTop);assert.equal(next.runway,reserve-60);
 height+=next.runway-reserve;reserve=next.runway;
 }
});

test('the actual placement hook animates once and holds the prompt while tokens consume runway',()=>{
 const c=clock();let intrinsic=1200,reserve=0,bottom=0,starts=0;
 const scroller={scrollTop:400,clientHeight:800,get scrollHeight(){return intrinsic+reserve;},getBoundingClientRect:()=>({top:0}),scrollTo({top}){this.scrollTop=top;}};
 const row={getBoundingClientRect:()=>({top:1000-scroller.scrollTop})};
 const content={getBoundingClientRect:()=>({height:intrinsic+reserve}),style:{setProperty:(key,value)=>{reserve=parseFloat(value);}},querySelector:()=>row,querySelectorAll:()=>[row]};
 const motion={current:null},started={current:false},active={current:true},runway={current:0};
 const position=callback('positionSubmittedTurn',{
 scrollRef:{current:scroller},contentRef:{current:content},messages:[{id:'request',role:'user'},{id:'guidance',role:'user',steering:true}],
 submittedTopSpaceRef:{current:null},paneVisible:true, disableSubmittedRunway: false,getComputedStyle:()=>({paddingBottom:String(reserve)}),transcriptHasLayout:()=>true,CSS:{escape:x=>x},submittedTurnPlacement,
 submittedMotionRef:motion,submittedMotionStartedRef:started,submittedTurnActiveRef:active,submittedTurnRunwayRef:runway,submittedTurnAnchorOffsetRef:{current:undefined},submittedTurnReadingPositionRef:{current:false},
 pinnedRef:{current:false},userReleasedFollowRef:{current:false},setShowJump:()=>{},clearSubmittedTurnRunway:()=>{active.current=false;reserve=0;},
 lastScrollTopRef:{current:0},lastLaidOutScrollTopRef:{current:0},scrollToBottom:()=>bottom++,
 window:{matchMedia:()=>({matches:false})},animateSubmittedScroll:options=>{starts++;return animateSubmittedScroll({...options,...c});},
 });
 assert.equal(position(),true);assert.equal(scroller.scrollTop,400,'the send commit must not jump');
 c.frame(0);c.frame(55);assert.ok(scroller.scrollTop>400&&scroller.scrollTop<840);
 const mid=scroller.scrollTop;intrinsic+=60;position();assert.equal(scroller.scrollTop,mid,'token commit must not snap the active animation');
 c.frame(110);c.frame(500);assert.equal(scroller.scrollTop,840);assert.equal(starts,1);
 intrinsic+=60;position();assert.equal(scroller.scrollTop,840);assert.equal(starts,1);assert.equal(bottom,0);
 assert.equal(reserve,320);
});
test('real reader input cancels placement and releases both held anchors immediately',()=>{
 let canceled=0,released=0;
 const active={current:true},pinned={current:false},manual={current:false},anchor={current:{messageId:'old'}};
 const handler=callback('markScrollGesture',{
 cancelBottomMotion:()=>{},retainSubmittedReadingPosition:()=>false,readScrollInputContext:()=>({}),scrollRef:{current:null},contentRef:{current:null},
 isScrollGestureInput:()=>true,lastScrollGestureAtRef:{current:0},submittedMotionRef:{current:{}},
 cancelFollowScroll:()=>{},refreshJumpVisibility:()=>{},cancelSubmittedMotion:()=>canceled++,submittedTurnActiveRef:active,pinnedRef:pinned,userReleasedFollowRef:manual,
 releaseDisclosureAnchor:()=>released++,settledHistoryAnchorRef:anchor,
 });
 handler({type:'wheel',deltaY:-40});assert.equal(canceled,1);assert.equal(active.current,false);assert.equal(manual.current,true);assert.equal(released,1);assert.equal(anchor.current,null);
});
