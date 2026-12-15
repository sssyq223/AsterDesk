const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = process.env.ASTERDESK_TEST_ROOT?.replaceAll('\\', '/') || path.resolve(__dirname, '../../../..').replaceAll('\\', '/');
const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, 'PI_SCRATCH_DIR required; isolated browser only');
const { build } = require(require.resolve('esbuild', { paths: [root + '/packages/remote-web'] }));
const { compile } = require(require.resolve('tailwindcss', { paths: [root + '/apps/desktop'] }));
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_PATH || path.join(scratch, 'browser-check/node_modules/playwright'));
(async () => {
  const dir = path.join(scratch, 'manual-continuation-browser'); fs.mkdirSync(dir, { recursive: true });
  await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {ManualContinuationAction} from '${root}/apps/desktop/src/components/ManualContinuationAction';
    import '${root}/apps/desktop/src/styles/globals.css';
    const candidates=[
      {reportTurnId:'technical-turn-111',reportMessageId:'technical-message-111',reportDigest:'digest-one',report:'\\n\\n已完成手动续做，等待原助手核验\\n<img src=x onerror="window.injected=true">\\n'+('LongUnbrokenEvidence'.repeat(18)+'\\n').repeat(24)},
      {reportTurnId:'technical-turn-222',reportMessageId:'technical-message-222',reportDigest:'digest-two',report:'第二份报告：'+ '需要核验的证据摘要'.repeat(20)+'\\n完整的第二份报告。'}
    ];
    window.fixture={candidates,calls:[],reads:0,mode:'normal',active:'owner'};
    const app=createRoot(document.getElementById('root'));let key=0;
    window.reset=(mode='normal')=>{Object.assign(window.fixture,{mode,calls:[],reads:0,active:'owner'});app.render(<React.StrictMode><ManualContinuationAction key={++key} request={{expectedSourceSessionId:'owner',workerSessionId:'worker',originalMessageId:'original',originalTurnId:'original-turn'}}/></React.StrictMode>)};
    window.reset();
  `, resolveDir: root + '/apps/desktop', loader: 'tsx' }, bundle: true, platform: 'browser', format: 'iife', outfile: dir + '/app.js', jsx: 'automatic', conditions: ['style'], loader: { '.woff2': 'file', '.woff': 'file', '.png': 'file', '.svg': 'file' }, plugins: [{ name: 'external-boundary-mocks', setup(builder) {
    builder.onResolve({filter:/^(\.\.\/lib\/api|\.\.\/stores\/app-store|react-i18next)$/}, args=>({path:args.path,namespace:'fixture'}));
    builder.onLoad({filter:/.*/,namespace:'fixture'}, args=>({loader:'js',resolveDir:root+'/apps/desktop',contents:
      args.path==='react-i18next' ? `import zh from '${root}/packages/i18n/src/locales/zh-CN/index.ts';export const useTranslation=()=>({t:key=>key.split('.').reduce((v,k)=>v[k],zh)});` :
      args.path.includes('app-store') ? `export const useAppStore={getState:()=>({activeSessionId:window.fixture.active})};` : `export const api={
        getManualContinuationCandidates:async()=>{const f=window.fixture;f.reads++;if(f.mode==='loading')await new Promise(resolve=>f.resolveRead=resolve);if(f.mode==='read-error'&&f.reads===1)throw Error('offline');return {candidates:f.mode==='empty'?[]:f.candidates,alreadySent:false}},
        confirmManualContinuation:async input=>{const f=window.fixture;f.calls.push(input);if(f.mode==='send-error'&&f.calls.length===1)throw Error('temporary');if(f.mode==='pending')await new Promise(resolve=>f.resolveSend=resolve);return {}}
      };`
    }));
  }}] });
  const cssPath=path.join(dir,'app.css'); const css=await compile(fs.readFileSync(cssPath,'utf8'));fs.writeFileSync(cssPath,css.build([]));
  fs.writeFileSync(path.join(dir,'index.html'),'<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Manual report hand-back · isolated component fixture</title><link rel="stylesheet" href="app.css"><style>body{margin:0}main{padding:24px}#root{height:auto}#background{margin:16px 0}</style><main><p>手动续做报告 · 演示数据</p><button id="background">Background</button><div id="root"></div></main><script src="app.js"></script></html>');
  const browser=await chromium.launch({headless:true,executablePath:process.env.ASTERDESK_BROWSER_PATH||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'});
  const screenshots=[],checks=[],errors=[];
  try {
    const page=await browser.newPage();page.on('pageerror',e=>errors.push(e.message));
    const openButton=()=>page.getByRole('button',{name:'选择续做报告',exact:true});
    const confirm=()=>page.getByRole('button',{name:'交回助手（待验收）',exact:true});
    const close=()=>page.getByRole('button',{name:'关闭',exact:true});
    const calls=()=>page.evaluate(()=>window.fixture.calls);
    const reset=async mode=>{await page.evaluate(mode=>window.reset(mode),mode);await page.locator('dialog').waitFor({state:'detached'});};
    const open=async()=>{await openButton().click();await page.locator('dialog[open]').waitFor();};
    const layout=async()=>{
      const result=await page.locator('dialog').evaluate(d=>{const r=d.getBoundingClientRect(),f=d.querySelector('footer').getBoundingClientRect();return {modal:d.matches(':modal'),horizontal:d.scrollWidth>d.clientWidth+1,inside:r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight,footer:f.bottom<=innerHeight,bodyOverflow:document.documentElement.scrollWidth>innerWidth};});
      assert.deepEqual(result,{modal:true,horizontal:false,inside:true,footer:true,bodyOverflow:false});
    };
    await page.goto(pathToFileURL(path.join(dir,'index.html')).href);
    for(const [width,height] of [[1100,800],[390,844]]) for(const theme of ['light','dark']) {
      await page.setViewportSize({width,height});await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);await reset('normal');await open();
      assert.equal(await page.evaluate(()=>document.activeElement.tagName),'H2');assert.equal(await confirm().isDisabled(),true);
      const labels=await page.locator('select option').allTextContents();assert.match(labels[1],/^1\. 已完成手动续做/);assert.match(labels[2],/^2\. 第二份报告/);assert.ok(labels[2].length<=80);assert.ok(labels.every(label=>!label.includes('technical-')));
      await page.locator('select').selectOption('technical-message-111');assert.equal((await calls()).length,0);
      assert.equal(await page.locator('pre').textContent(),await page.evaluate(()=>window.fixture.candidates[0].report));
      assert.equal(await page.locator('dialog img').count(),0);assert.equal(await page.evaluate(()=>!!window.injected),false);
      await layout();
      // Native modal background is inert; repeated keyboard traversal stays inside.
      await page.locator('#background').evaluate(e=>e.focus());assert.equal(await page.evaluate(()=>document.querySelector('dialog').contains(document.activeElement)),true);
      for(let i=0;i<9;i++){await page.keyboard.press('Tab');assert.equal(await page.evaluate(()=>document.querySelector('dialog').contains(document.activeElement)),true);}
      await page.locator('.manual-continuation-body').evaluate(e=>e.scrollTop=0);
      const screenshot=path.join(dir,`handback-${width}-${theme}.png`);await page.screenshot({path:screenshot});screenshots.push(screenshot);
      await page.keyboard.press('Escape');await page.locator('dialog').waitFor({state:'detached'});assert.equal(await openButton().evaluate(e=>e===document.activeElement),true);
      assert.equal(await page.evaluate(()=>document.body.style.overflow),'');assert.equal((await calls()).length,0);
    }
    checks.push('4 viewport/theme layouts, readable bounded labels, native modal/inert/focus/Escape/restore, escaped full preview, selection never sends');
    await reset('loading');await open();assert.equal(await confirm().isDisabled(),true);assert.equal(await close().isDisabled(),true);await page.keyboard.press('Escape');assert.equal(await page.locator('dialog[open]').count(),1);await page.evaluate(()=>window.fixture.resolveRead());await page.locator('select').waitFor();await close().click();
    await reset('empty');await open();await page.getByText('暂无可发送的已完成报告。',{exact:false}).waitFor();assert.equal(await page.locator('select').count(),0);assert.equal(await confirm().isDisabled(),true);await close().click();
    await reset('read-error');await open();await page.getByRole('alert').waitFor();await page.getByRole('button',{name:'重试',exact:true}).click();await page.locator('select').waitFor();assert.equal((await calls()).length,0);await close().click();
    await reset('send-error');await open();await page.locator('select').selectOption('technical-message-222');await confirm().click();await page.getByRole('alert').waitFor();assert.equal((await calls()).length,1);assert.equal(await page.locator('select').inputValue(),'technical-message-222');await confirm().click();await page.getByText('报告已交回，等待核验。原任务仍保持已中断。',{exact:true}).waitFor();assert.equal((await calls()).length,2);assert.deepEqual((await calls())[0],(await calls())[1]);await close().click();
    await reset('pending');await open();await page.locator('select').selectOption('technical-message-111');await confirm().click();assert.equal(await confirm().isDisabled(),true);await confirm().evaluate(e=>e.click());await page.keyboard.press('Escape');assert.equal(await page.locator('dialog[open]').count(),1);assert.equal((await calls()).length,1);assert.equal((await calls())[0].confirmation,true);assert.equal((await calls())[0].report,undefined);await page.evaluate(()=>window.fixture.resolveSend());await page.getByText('报告已交回，等待核验。原任务仍保持已中断。',{exact:true}).waitFor();await close().click();assert.equal(await openButton().evaluate(e=>e===document.activeElement),true);
    assert.equal(await page.locator('button button').count(),0);
    checks.push('loading/pending guard, empty explanation, read retry, exact send retry, confirm once, close restoration, no nested buttons');
    assert.deepEqual(errors,[]);fs.writeFileSync(path.join(dir,'results.json'),JSON.stringify({checks,screenshots,errors},null,2));console.log(JSON.stringify({checks,screenshots,errors}));
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exit(1)});