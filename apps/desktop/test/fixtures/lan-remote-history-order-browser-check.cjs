const {chromium}=require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || 'playwright');
const {spawn}=require('node:child_process');const assert=require('node:assert/strict');const path=require('node:path');
const root=path.resolve(__dirname,'../../../..'),scratch=process.env.PI_SCRATCH_DIR;
if(!scratch)throw Error('PI_SCRATCH_DIR is required');
const child=spawn(process.execPath,['apps/desktop/test/fixtures/lan-remote-browser-server.mjs'],{cwd:root,env:{...process.env,ASTERDESK_LAN_BROWSER_SCENARIO:'collaboration',TEMP:scratch,TMP:scratch},stdio:['ignore','pipe','pipe','ipc']});let browser,page;let stderr='';child.stderr.on('data',b=>stderr+=b);
(async()=>{
 const address=await new Promise((resolve,reject)=>{let s='';const timer=setTimeout(()=>reject(Error('timeout '+stderr)),30000);child.stdout.on('data',b=>{s+=b;const line=s.split('\n').find(x=>x.startsWith('{'));if(line){clearTimeout(timer);resolve(JSON.parse(line))}});child.once('exit',code=>reject(Error('fixture '+code+' '+stderr)))});
 browser=await chromium.launch({headless:true,executablePath:process.env.ASTERDESK_BROWSER_EXECUTABLE});page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const u=new URL(address.url);u.hostname='127.0.0.1';await page.goto(u.href);await page.locator('#composer:not([hidden])').waitFor();await page.locator('#openSessions').click();await page.locator('.project-toggle').filter({hasText:'AsterDesk'}).click();await page.locator('[data-session-id="browser-test-session"]').click();
 const result=await page.evaluate(()=>{
 setDrawer(false);AsterDeskSidebar.clearTranscript(document.querySelector('#chat'));transcript.clear();
 const msg=(id,time,text,role='user')=>({id,createdAt:'2026-10-24T'+time+':00.000Z',role,text,status:'complete'});
 hasMoreHistory=true;turnState={active:false,startedAt:0,endedAt:0,status:'已完成'};
 transcript=mergeTranscriptHistory([msg('evening','14:06','最新回复','assistant'),msg('continue','14:08','继续吧')],[msg('afternoon','07:54','下午旧消息'),msg('stream','14:09','最新进展','assistant')],true);
 renderTranscript();const initial=[...transcript.keys()];
 upsertMessage(msg('replayed-old','07:55','旧事件重放'));upsertMessage(msg('late','14:07','延迟到达的消息'));renderTranscript();
 return {initial,after:[...transcript.keys()]};
 });
 assert.deepEqual(result.initial,['evening','continue','stream']);assert.deepEqual(result.after,['evening','late','continue','stream']);
 assert.equal(await page.locator('[data-message-id="afternoon"]').count(),0);assert.equal(await page.locator('[data-message-id="replayed-old"]').count(),0);
 assert.deepEqual(errors,[]);console.log(JSON.stringify({pass:true,checks:['old cache excluded from paged window','delayed event positioned','new stream retained','no browser errors']}));
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{if(browser)await browser.close();child.kill()});
