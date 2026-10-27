const {chromium}=require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || 'playwright');
const {spawn}=require('node:child_process');const assert=require('node:assert/strict');const path=require('node:path');
const root=path.resolve(__dirname,'../../../..'),scratch=process.env.PI_SCRATCH_DIR;
if(!scratch)throw Error('PI_SCRATCH_DIR is required');
const child=spawn(process.execPath,['apps/desktop/test/fixtures/lan-remote-browser-server.mjs'],{cwd:root,env:{...process.env,ASTERDESK_LAN_BROWSER_SCENARIO:'collaboration',TEMP:scratch,TMP:scratch},stdio:['ignore','pipe','pipe','ipc']});let browser,page;let stderr='';child.stderr.on('data',b=>stderr+=b);
(async()=>{
 const address=await new Promise((resolve,reject)=>{let s='';const timer=setTimeout(()=>reject(Error('timeout '+stderr)),30000);child.stdout.on('data',b=>{s+=b;const line=s.split('\n').find(x=>x.startsWith('{'));if(line){clearTimeout(timer);resolve(JSON.parse(line))}});child.once('exit',code=>reject(Error('fixture '+code+' '+stderr)))});
 browser=await chromium.launch({headless:true,executablePath:process.env.ASTERDESK_BROWSER_EXECUTABLE});page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const u=new URL(address.url);u.hostname='127.0.0.1';await page.goto(u.href);await page.locator('#composer:not([hidden])').waitFor();await page.locator('#openSessions').click();await page.locator('.project-toggle').filter({hasText:'AsterDesk'}).click();await page.locator('[data-session-id="browser-test-session"]').click();
 // Isolated UI fixture, no model calls or user session data.
 await page.evaluate(()=>{setDrawer(false);AsterDeskSidebar.clearTranscript(document.querySelector('#chat'));transcript.clear();turnState={active:true,startedAt:Date.now()-1000,endedAt:0,status:'正在工作'};transcript.set('status-user',{id:'status-user',role:'user',text:'测试手机执行中图标和上下文颜色',status:'complete'});transcript.set('status-tool',{id:'status-tool',role:'tool',toolName:'Bash',toolStatus:'running',status:'streaming',toolArgs:{command:'test'},text:''});renderTranscript()});
 await page.locator('.tool-activity-group.active .tool-spinner').waitFor();
 await page.waitForFunction(()=>document.querySelector('#sessionDrawer').getBoundingClientRect().right<=0);
 for(const theme of ['light','dark']) {
  await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
  const spinner=await page.locator('.tool-activity-icon .tool-spinner').evaluate(el=>{const s=getComputedStyle(el),r=el.getBoundingClientRect();return {width:r.width,height:r.height,style:s.borderTopStyle,border:parseFloat(s.borderTopWidth),animation:s.animationName,color:s.borderTopColor,track:s.borderRightColor}});
  assert.ok(spinner.width>=10&&spinner.height>=10,JSON.stringify(spinner));assert.equal(spinner.style,'solid');assert.ok(spinner.border>0);assert.equal(spinner.animation,'spin');assert.notEqual(spinner.color,spinner.track);
  assert.ok((await page.locator('.tool-activity-group > .tool-activity-header').innerText()).includes('正在运行命令'));
  for(const display of ['used','remaining']) {
   for(const [used,level] of [[74,'comfortable'],[75,'warning'],[89,'warning'],[90,'critical'],[100,'critical'],[10,'comfortable'],[0,'comfortable']]) {
    const result=await page.evaluate(({used,display})=>{applyRemoteContextUsage({contextTokens:used*1000,contextWindow:100000,display,contextGeneration:1});renderContext();const q=s=>document.querySelector(s);return {level:q('#context').dataset.level,panel:q('#contextPanel').dataset.level,text:q('#contextValue').textContent,color:getComputedStyle(q('#contextValue')).color,ring:getComputedStyle(q('#contextRing')).backgroundImage,meter:getComputedStyle(q('#contextMeter')).backgroundColor}}, {used,display});
    assert.equal(result.level,level);assert.equal(result.panel,level);assert.equal(result.text,(display==='used'?used:100-used)+'%');assert.equal(result.color,result.meter);assert.ok(result.ring.includes(result.color));
   }
  }
  const colors=await page.evaluate(()=>{const result=[];for(const used of [10,80,95]){applyRemoteContextUsage({contextTokens:used*1000,contextWindow:100000,display:'used',contextGeneration:1});renderContext();result.push(getComputedStyle(document.querySelector('#contextMeter')).backgroundColor)}return result});
  assert.equal(new Set(colors).size,3);
  await page.evaluate(()=>{document.querySelector('#contextPanel').hidden=false});
  await page.screenshot({path:path.join(scratch,'mobile-status-'+theme+'.png')});
 }
 await page.evaluate(()=>{applyRemoteContextUsage({contextGeneration:2,contextTokens:10000,contextWindow:100000});applyRemoteContextUsage({contextGeneration:1,contextTokens:99000});renderContext()});
 assert.equal(await page.locator('#context').getAttribute('data-level'),'comfortable');
 await page.evaluate(()=>{remoteContextUsage=null;renderContext()});assert.equal(await page.locator('#context').getAttribute('data-level'),'unknown');
 await page.evaluate(()=>{transcript.set('status-tool',{...transcript.get('status-tool'),toolStatus:'success',status:'complete',toolResult:'done'});renderTranscript()});
 await page.waitForFunction(()=>!document.querySelector('.tool-activity-icon .tool-spinner'));
 assert.ok((await page.locator('.tool-activity-group > .tool-activity-header').innerText()).includes('已运行命令'));
 assert.deepEqual(errors,[]);console.log(JSON.stringify({pass:true,checks:['visible running spinner in both themes','completed icon transition','context thresholds 75/90','used and remaining display','ring and meter colors','compaction reset and stale generation','unknown usage']}));
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{if(browser)await browser.close();child.kill()});
