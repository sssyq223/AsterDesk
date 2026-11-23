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
 const q={question:'这三件通勤上衣，你更倾向哪一件？',options:['针织衫','长袖衬衫','短夹克'],optionDetails:[{option:'针织衫',description:'演示数据，不代表实际商品。'+ '历史详情应完整展示，只有整个对话框可以滚动。'.repeat(22),imageUrl:'https://fixture.invalid/a.png',facts:Array.from({length:6},(_,i)=>({label:'详情 '+(i+1),value:'演示信息，价格与库存需要重新确认。'.repeat(5)}))},{option:'长袖衬衫',description:'已记录当时的选择。价格、库存需重新核实，查看历史不会下单。',imageUrl:'https://fixture.invalid/b.png',sourceUrl:'https://fixture.invalid/source',facts:[{label:'来源',value:'演示链接，不是真实商品'},{label:'版型',value:'标准版型'},{label:'材质',value:'以商品页面为准'},{label:'颜色',value:'蓝色'},{label:'场景',value:'日常通勤'},{label:'状态',value:'演示数据，尚未核实'}]}]};
 const app=createRoot(document.getElementById('root'));let n=0;
 window.renderCase=(kind='answered')=>{const answers=kind==='unanswered'?[null,null]:kind==='interrupted'?null:[['长袖衬衫'],['周五再决定']];window.original=JSON.stringify(answers);app.render(<DecisionReceipt key={++n} request={{requestId:'record-'+n,questions:[q,{question:'还有什么补充？',options:['现在','稍后']}]}} answers={answers} status={kind} t={t}/>)};window.renderCase();
 `,resolveDir:root+'/apps/desktop',loader:'tsx'},bundle:true,conditions:['style'],platform:'browser',format:'iife',jsx:'automatic',outfile:dir+'/app.js',loader:{'.woff2':'file','.woff':'file','.png':'file','.svg':'file'}});
 const cssPath=path.join(dir,'app.css');fs.writeFileSync(cssPath,(await compile(fs.readFileSync(cssPath,'utf8'))).build([]));
 fs.writeFileSync(path.join(dir,'index.html'),'<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="app.css"><style>body{padding:24px}#root{height:auto;max-width:800px;margin:0 auto}</style><main class="assistant-conversation"><div id="root" class="assistant-chat-replies"></div></main><script src="app.js"></script></html>');
 const browser=await chromium.launch({headless:true,executablePath:process.env.ASTERDESK_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
 const errors=[],requests=[],results=[];
 try {const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));
 await page.route('https://fixture.invalid/**',route=>{requests.push({url:route.request().url(),referer:route.request().headers().referer});return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="500" height="240"><rect width="500" height="240" fill="#e5edf4"/><text x="90" y="130" font-size="28" fill="#304050">Recorded choice · demo</text></svg>'})});
 const checkLayout=async(compact=false)=>{
   const dialog=page.getByRole('dialog');await dialog.evaluate(e=>{e.scrollTop=0});
   const layout=await dialog.evaluate(e=>{
     const d=e.getBoundingClientRect(),detail=e.querySelector('.asktool-candidate-detail'),c=detail.getBoundingClientRect();
     const image=e.querySelector('.asktool-choice-image')?.getBoundingClientRect(),copy=e.querySelector('.asktool-choice-copy').getBoundingClientRect();
     const nested=[...e.querySelectorAll('.asktool-candidate-detail,.asktool-choice-content,.asktool-choice-copy,.asktool-dialog-footer,h2')];
     const arrows=[...e.querySelectorAll('.asktool-candidate-nav > button')].map(b=>b.getBoundingClientRect());
     return {x:d.x,y:d.y,right:d.right,bottom:d.bottom,width:innerWidth,height:innerHeight,outerScroll:e.scrollHeight>e.clientHeight,
       nestedOverflow:nested.some(n=>n.scrollHeight>n.clientHeight+(n===detail?0:1)||getComputedStyle(n).overflowY!=='visible'),
       horizontalOverflow:[e,...nested].some(n=>n.scrollWidth>n.clientWidth+1)||document.documentElement.scrollWidth>innerWidth,
       twoColumns:image&&image.right<=copy.left&&Math.abs(image.top-copy.top)<1,stacked:image&&image.bottom<=copy.top,
       sideNavigation:arrows[0].right<=c.left&&arrows[1].left>=c.right,
       header:[...e.querySelector('.asktool-dialog-heading').children].map(n=>n.tagName),
       imageFit:e.querySelector('img')?getComputedStyle(e.querySelector('img')).objectFit:null};
   });
   assert.ok(layout.x>=0&&layout.y>=0&&layout.right<=layout.width&&layout.bottom<=layout.height+1,JSON.stringify(layout));
   assert.equal(layout.nestedOverflow,false,JSON.stringify(layout));assert.equal(layout.horizontalOverflow,false,JSON.stringify(layout));
   assert.equal(layout.width>=680?layout.twoColumns:layout.stacked,true,JSON.stringify(layout));
   assert.equal(layout.sideNavigation,true);assert.deepEqual(layout.header,['H2','BUTTON']);if(layout.imageFit)assert.equal(layout.imageFit,'contain');
   if(compact&&layout.width>=930&&layout.height>=575)assert.equal(layout.outerScroll,false,'six typical history facts fit');
   for(const button of await dialog.locator('.asktool-dialog-footer button').all()){
     await button.scrollIntoViewIfNeeded();assert.ok(await button.evaluate(e=>{const r=e.getBoundingClientRect(),d=e.closest('dialog').getBoundingClientRect();return r.top>=d.top&&r.bottom<=d.bottom&&e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}),'history footer physically reachable');
   }
   if(layout.outerScroll)assert.ok(await dialog.evaluate(e=>e.scrollTop>0),'outer scroll reaches history footer');
   return layout;
 };
 for(const [width,height] of [[1311,800],[930,575],[390,600],[700,320]])for(const theme of ['light','dark']){
 await page.setViewportSize({width,height});const before=requests.length;await page.goto('file:///'+path.join(dir,'index.html').replaceAll('\\','/'));await page.evaluate(v=>document.documentElement.dataset.theme=v,theme);
 const receipt=page.locator('#root button').first();await receipt.waitFor();assert.equal(requests.length,before,'collapsed receipt must not load images');
 const geometry=await receipt.evaluate(el=>{const host=document.getElementById('root').getBoundingClientRect(),box=el.getBoundingClientRect(),title=el.querySelector('.asktool-decision-title');const original=title.textContent;title.textContent=original.repeat(12);const long=el.getBoundingClientRect(),titleWidth=title.getBoundingClientRect().width;title.textContent=original;return {left:box.left,hostLeft:host.left,width:box.width,hostWidth:host.width,longWidth:long.width,titleWidth,radius:getComputedStyle(el).borderRadius}});
 assert.ok(Math.abs(geometry.left-geometry.hostLeft)<1,'receipt aligns to transcript left edge');assert.ok(geometry.longWidth<=geometry.hostWidth+1&&geometry.titleWidth<=340.5,'long title stays bounded');assert.equal(geometry.radius,'24px');if(width>700)assert.ok(geometry.width<geometry.hostWidth-100,'receipt does not fill the row');
 await page.screenshot({path:path.join(dir,`receipt-${width}-${theme}.png`)});await receipt.click();const dialog=page.getByRole('dialog');await dialog.waitFor();await page.locator('.asktool-choice-image img').waitFor();await page.waitForFunction(()=>document.querySelector('.asktool-choice-image img')?.complete);
 assert.ok(requests.slice(before).every(r=>r.url.endsWith('/b.png')&&!r.referer),'only selected visible image, no referrer');
 assert.equal(await dialog.locator('input,textarea,button[type=submit]').count(),0);
 assert.equal(await dialog.getByRole('button',{name:/提交|跳过|全部拒绝/}).count(),0);
 assert.ok((await dialog.innerText()).includes('长袖衬衫'));
 await dialog.evaluate(async el => { await Promise.all(el.getAnimations().map(a => a.finished.catch(() => {}))); }); const box=await dialog.boundingBox();console.log(JSON.stringify({width,height,box}));assert.ok(Math.abs(box.x+box.width/2-width/2)<2&&Math.abs(box.y+box.height/2-height/2)<2,'centered');
 const original=await page.evaluate(()=>window.original);const layout=await checkLayout(true);await dialog.evaluate(e=>{e.scrollTop=0});
 await page.screenshot({path:path.join(dir,`history-${width}-${theme}.png`)});
 await dialog.locator('.asktool-candidate-nav > button').first().click();await page.getByRole('heading',{name:'针织衫',exact:true}).waitFor();
 await page.waitForFunction(()=>document.querySelector('img')?.naturalWidth>0);const longLayout=await checkLayout();assert.equal(longLayout.outerScroll,true,'long history uses dialog scrolling');
 await page.screenshot({path:path.join(dir,`history-long-footer-${width}-${theme}.png`)});
 await dialog.locator('.asktool-candidate-nav > button').last().click();await page.getByRole('heading',{name:'长袖衬衫',exact:true}).waitFor();
 assert.equal(await dialog.evaluate(e=>e.scrollTop),0,'candidate navigation resets whole-dialog scroll');
 await dialog.locator('.asktool-history-navigation button').last().click();await page.getByRole('heading',{name:'还有什么补充？',exact:true}).waitFor();
 assert.ok((await dialog.innerText()).includes('周五再决定'),'recorded custom answer remains visible');
 assert.equal(await dialog.locator('input,textarea,button[type=submit]').count(),0);
 await dialog.locator('.asktool-history-navigation button').first().click();await page.getByRole('heading',{name:'长袖衬衫',exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.original),original,'browsing history never mutates answers');
 await page.keyboard.press('Escape');await dialog.waitFor({state:'detached'});await receipt.click();await page.getByRole('dialog').waitFor();await page.keyboard.press('Escape');
 results.push({width,height,theme,layout,longLayout,passed:true});
 }
 assert.deepEqual(errors,[]);fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify({results,errors,requests},null,2));console.log(JSON.stringify({passed:results.length,errors,results:path.join(dir,'results.json')}));
 } finally {await browser.close()}
})().catch(e=>{console.error(e);process.exit(1)});
