const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=(process.env.ASTERDESK_TEST_ROOT||path.resolve(__dirname,'../../../..')).replaceAll('\\','/');
const scratch=process.env.PI_SCRATCH_DIR;assert.ok(scratch,'PI_SCRATCH_DIR required');
const {build}=require(require.resolve('esbuild',{paths:[root+'/packages/remote-web']}));
const {compile}=require(require.resolve('tailwindcss',{paths:[root+'/apps/desktop']}));
const {chromium}=require(process.env.ASTERDESK_PLAYWRIGHT_PATH||path.join(scratch,'browser-check/node_modules/playwright'));
(async()=>{
 const dir=path.join(scratch,'decision-receipt-browser');fs.mkdirSync(dir,{recursive:true});
 await build({stdin:{contents:`
 import React from 'react';import {createRoot} from 'react-dom/client';
 import {DecisionReceipt} from '${root}/packages/chat-ui/src/transcript';
 import {sharedChatCss} from '${root}/packages/shared/src/chat-ui';
 import {zhCN} from '${root}/packages/i18n/src/locales/zh-CN';
 import '${root}/apps/desktop/src/styles/globals.css';
 import '${root}/apps/desktop/src/features/chat/transcript/assistant-conversation.css';
 const style=document.createElement('style');style.textContent=sharedChatCss;document.head.append(style);
 const t=(key,options={})=>String(key.split('.').reduce((v,k)=>v?.[k],zhCN)||options.defaultValue||key).replace(/\\{\\{(\\w+)\\}\\}/g,(_,k)=>String(options[k]??k));
 const q={question:'这三件通勤上衣，你更倾向哪一件？',options:['针织衫','长袖衬衫','短夹克'],optionDetails:[{option:'针织衫',description:'演示数据，不代表实际商品。',imageUrl:'https://fixture.invalid/a.png'},{option:'长袖衬衫',description:'已记录当时的选择。价格、库存需重新核实，查看历史不会下单。',imageUrl:'https://fixture.invalid/b.png',sourceUrl:'https://fixture.invalid/source',facts:[{label:'来源',value:'演示链接，不是真实商品'}]}]};
 const app=createRoot(document.getElementById('root'));let n=0;
 window.renderCase=(kind='answered')=>{const answers=kind==='unanswered'?[null,null]:kind==='interrupted'?null:[['长袖衬衫'],['周五再决定']];window.original=JSON.stringify(answers);app.render(<DecisionReceipt key={++n} request={{requestId:'record-'+n,questions:[q,{question:'还有什么补充？',options:['现在','稍后']}]}} answers={answers} status={kind} t={t}/>)};window.renderCase();
 `,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,conditions:['style'],platform:'browser',format:'iife',jsx:'automatic',outfile:dir+'/app.js',loader:{'.woff2':'file','.woff':'file','.png':'file','.svg':'file'}});
 const cssPath=path.join(dir,'app.css');fs.writeFileSync(cssPath,(await compile(fs.readFileSync(cssPath,'utf8'))).build([]));
 fs.writeFileSync(path.join(dir,'index.html'),'<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="app.css"><style>body{padding:24px}#root{height:auto;max-width:800px;margin:0 auto}</style><main class="assistant-conversation"><div id="root" class="assistant-chat-replies"></div></main><script src="app.js"></script></html>');
 const browser=await chromium.launch({headless:true,executablePath:process.env.ASTERDESK_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 const errors=[],requests=[],results=[];
 try {const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.route('https://fixture.invalid/**',route=>{requests.push({url:route.request().url(),referer:route.request().headers().referer});return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="500" height="240"><rect width="500" height="240" fill="#e5edf4"/><text x="90" y="130" font-size="28" fill="#304050">Recorded choice · demo</text></svg>'})});
 for(const [width,height] of [[1100,800],[390,600]])for(const theme of ['light','dark']){
 await page.setViewportSize({width,height});const before=requests.length;await page.goto('file:///'+path.join(dir,'index.html').replaceAll('\\','/'));await page.evaluate(v=>document.documentElement.dataset.theme=v,theme);
 const receipt=page.locator('#root button').first();await receipt.waitFor();assert.equal(requests.length,before,'collapsed receipt must not load images');
 await page.screenshot({path:path.join(dir,`receipt-${width}-${theme}.png`)});await receipt.click();const dialog=page.getByRole('dialog');await dialog.waitFor();await page.locator('.asktool-choice-image img').waitFor();await page.waitForFunction(()=>document.querySelector('.asktool-choice-image img')?.complete);
 assert.ok(requests.slice(before).every(r=>r.url.endsWith('/b.png')&&!r.referer),'only selected visible image, no referrer');
 assert.equal(await dialog.locator('input,textarea,button[type=submit]').count(),0);
 assert.equal(await dialog.getByRole('button',{name:/提交|跳过|全部拒绝/}).count(),0);
 assert.ok((await dialog.innerText()).includes('长袖衬衫'));
 await dialog.evaluate(async el => { await Promise.all(el.getAnimations().map(a => a.finished.catch(() => {}))); }); const box=await dialog.boundingBox();console.log(JSON.stringify({width,height,box}));assert.ok(Math.abs(box.x+box.width/2-width/2)<2&&Math.abs(box.y+box.height/2-height/2)<2,'centered');
 await page.screenshot({path:path.join(dir,`history-${width}-${theme}.png`)});
 await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});await receipt.click();await page.getByRole('dialog').waitFor();await page.keyboard.press('Escape');
 results.push({width,height,theme,passed:true});
 }
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify({results,errors,requests},null,2));console.log(JSON.stringify({passed:results.length,errors,results:path.join(dir,'results.json')}));
 } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
