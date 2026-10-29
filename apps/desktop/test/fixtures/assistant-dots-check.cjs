const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const scratch=process.env.PI_SCRATCH_DIR,root=process.env.ASTERDESK_TEST_ROOT;
const {chromium}=require(path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const css=fs.readFileSync(path.join(root,'apps/desktop/src/features/chat/transcript/assistant-conversation.css'),'utf8');
 for(const file of ['ChatTranscript.tsx','AssistantTurn.tsx']) {
  const src=fs.readFileSync(path.join(root,'apps/desktop/src/features/chat/transcript',file),'utf8');
  assert.match(src,/assistant-chat-typing[\s\S]*?aria-label="助理正在回复"><span aria-hidden="true">•••<\/span>/);
 }
 const browser=await chromium.launch({headless:true,executablePath:'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 try{
  const page=await browser.newPage({viewport:{width:600,height:240}});
  await page.setContent(`<meta charset="utf-8"><style>${css}body{font:24px Arial;padding:30px;--ds-bg-secondary:#f5f6f8;--ds-text-muted:#687b92}</style><div class="assistant-conversation"><div class="assistant-chat-bubble assistant-chat-typing" role="status" aria-label="助理正在回复"><span aria-hidden="true">•••</span></div></div>`);
  const states=[];
  for(const time of [100,500,900,1300]) {
   states.push(await page.locator('.assistant-chat-typing > span').evaluate((el,time)=>{
    const a=el.getAnimations()[0];a.pause();a.currentTime=time;
    return {clip:getComputedStyle(el).clipPath,width:el.parentElement.getBoundingClientRect().width};
   },time));
   if(time<1200) await page.screenshot({path:path.join(scratch,`assistant-dots-${time}.png`)});
  }
  assert.equal(new Set(states.slice(0,3).map(s=>s.clip)).size,3);
  assert.equal(states[0].clip,states[3].clip);
  assert.equal(new Set(states.map(s=>s.width)).size,1);
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await page.locator('.assistant-chat-typing > span').evaluate(el=>getComputedStyle(el).animationName),'none');
  console.log('PASS: one/two/three/repeat, fixed bubble width, both waiting slots, reduced-motion static fallback',JSON.stringify(states));
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
