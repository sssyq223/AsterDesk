const {chromium}=require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || 'playwright');
const {spawn}=require('node:child_process');const assert=require('node:assert/strict');const path=require('node:path');
const root=path.resolve(__dirname,'../../../..'),scratch=process.env.PI_SCRATCH_DIR;
if(!scratch)throw Error('PI_SCRATCH_DIR is required');
const child=spawn(process.execPath,['apps/desktop/test/fixtures/lan-remote-browser-server.mjs'],{cwd:root,env:{...process.env,ASTERDESK_LAN_BROWSER_SCENARIO:'collaboration',TEMP:scratch,TMP:scratch},stdio:['ignore','pipe','pipe','ipc']});let browser,page;let stderr='';child.stderr.on('data',b=>stderr+=b);
(async()=>{
 const address=await new Promise((resolve,reject)=>{let s='';const timer=setTimeout(()=>reject(Error('timeout '+stderr)),30000);child.stdout.on('data',b=>{s+=b;const line=s.split('\n').find(x=>x.startsWith('{'));if(line){clearTimeout(timer);resolve(JSON.parse(line))}});child.once('exit',code=>reject(Error('fixture '+code+' '+stderr)))});
 browser=await chromium.launch({headless:true,executablePath:process.env.ASTERDESK_BROWSER_EXECUTABLE});page=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 const u=new URL(address.url);u.hostname='127.0.0.1';await page.goto(u.href);await page.locator('#composer:not([hidden])').waitFor();await page.locator('#openSessions').click();await page.locator('.project-toggle').filter({hasText:'AsterDesk'}).click();await page.locator('[data-session-id="browser-test-session"]').click();
 await page.evaluate(()=>{setDrawer(false);AsterDeskSidebar.clearTranscript(document.querySelector('#chat'));transcript.clear();turnState={active:true,startedAt:Date.now()-1000,endedAt:0,status:'正在工作'};transcript.set('tools-user',{id:'tools-user',role:'user',text:'中文工具记录测试',status:'complete'});['Glob','Grep','ReadContext','Bash','PatchEdit','plugin_pi_browser_Browser','plugin_pi_session_orchestrator_SessionTask'].forEach((toolName,index)=>{const id='label-tool-'+index;transcript.set(id,{id,role:'tool',toolName,toolStatus:'success',status:'complete',toolArgs:{path:'README.md'},toolResult:'Original tool output'});});renderTranscript()});
 await page.locator('.tool-activity-group > .tool-activity-header').click();
 assert.deepEqual(await page.locator('.tool-row-name').allTextContents(),['查找文件','搜索内容','读取上下文','运行命令','编辑文件','操作浏览器','会话协作']);
 await page.locator('.tool-row-header').first().click();
 assert.ok((await page.locator('[data-message-id="label-tool-0"]').innerText()).includes('README.md'));
 assert.ok((await page.locator('[data-message-id="label-tool-0"]').innerText()).includes('Original tool output'));
 assert.equal(await page.evaluate(()=>transcript.get('label-tool-0').toolName),'Glob');
 assert.deepEqual(errors,[]);console.log(JSON.stringify({pass:true,checks:['Chinese expanded names','raw tool identity unchanged','arguments and result unchanged']}));
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{if(browser)await browser.close();child.kill()});
