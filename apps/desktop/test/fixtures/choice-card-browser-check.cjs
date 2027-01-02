const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = process.env.ASTERDESK_TEST_ROOT?.replaceAll('\\', '/') || path.resolve(__dirname, '../../../..').replaceAll('\\', '/');
const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, 'PI_SCRATCH_DIR is required; no real profile is used');
const { build } = require(require.resolve('esbuild', { paths: [root + '/packages/remote-web'] }));
const { compile } = require(require.resolve('tailwindcss', { paths: [root + '/apps/desktop'] }));
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_PATH || path.join(scratch, 'browser-check/node_modules/playwright'));
(async () => {
  const dir = path.join(scratch, 'choice-card-browser'); fs.mkdirSync(dir, { recursive: true });
  // Real production styles, including Tailwind theme tokens and the late shared-chat layer.
  // Only the fixture's outer placement is styled here, never the component under test.
  await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {QuestionCard} from '${root}/packages/chat-ui/src/question-card';
    import {sharedChatCss} from '${root}/packages/shared/src/chat-ui';
    import {en} from '${root}/packages/i18n/src/locales/en';
    import '${root}/apps/desktop/src/styles/globals.css';
    import '${root}/apps/desktop/src/features/chat/transcript/assistant-conversation.css';
    const style=document.createElement('style'); style.textContent=sharedChatCss; document.head.append(style);
    const t=(key,options={})=>String(key.split('.').reduce((value,k)=>value?.[k],en)||key).replace(/\\{\\{(\\w+)\\}\\}/g,(_,k)=>String(options[k]??k));
    const q={question:'Choose an approach — demo data',options:['Plan A · Guided','Plan B · Independent','Plan C · Discuss first'],optionDetails:[
      {option:'Plan A · Guided',description:'A structured approach with a clear review point. Compare the details, then select your preference. Nothing is executed by choosing a card.',imageUrl:'https://fixture.invalid/a.png',sourceUrl:'https://fixture.invalid/source',facts:[{label:'Pace',value:'Weekly review'},{label:'Effort',value:'To be confirmed'},{label:'Best for',value:'A shared starting point and regular feedback'}]},
      {option:'Plan B · Independent',description:'A flexible alternative with fewer check-ins. '+ 'Long demo detail for scrolling and comparison. '.repeat(10),imageUrl:'https://fixture.invalid/broken.png',facts:Array.from({length:6},(_,i)=>({label:'Detail '+(i+1),value:'Unverified demo information. '.repeat(5)}))}
    ]};
    const app=createRoot(document.getElementById('root')); let n=0,request,disabled=false,mode;
    function render(){ app.render(<><QuestionCard request={request} disabled={disabled} t={t} presentation={mode==='inline'?'inline':'comparison'}
      onSubmit={async answers=>{window.answers.push(answers); if(mode==='pending')await new Promise((resolve,reject)=>{window.settle={resolve,reject}}); if(window.failNext){window.failNext=false;throw Error('Demo submission failed')}}}
      onError={error=>{window.submitErrors.push(error.message);render()}}/>{window.submitErrors.length>0&&<p role="alert">{window.submitErrors.at(-1)}</p>}</>); }
    window.renderCase=(value='single')=>{mode=value;window.answers=[];window.submitErrors=[];disabled=false;
      const question=value==='legacy'?{question:'A text-only question',options:q.options}:value==='unsafe'?{...q,optionDetails:[{option:q.options[0],description:'Unsafe image is stripped',imageUrl:'http://fixture.invalid/unsafe.png',sourceUrl:'javascript:alert(1)'}]}:{...q,multiSelect:value==='multi'};
      if(value==='readOnly')question.optionDetails=q.optionDetails.map((detail,i)=>i===0?{...detail,imageUrl:'https://fixture.invalid/read-only.png'}:detail);
      if(value==='six')question.optionDetails=q.optionDetails.map((detail,i)=>i===0?{...detail,facts:[...detail.facts,{label:'Review',value:'After one week'},{label:'Availability',value:'Check with provider'},{label:'Status',value:'Demo data only'}]}:detail);
      request={requestId:String(++n),questions:value==='empty'?[]:value==='questions'?[question,{...q,question:'Choose a follow-up — demo data'}]:[question]};render();};
    window.setDisabled=value=>{disabled=value;render()};
    window.changeQuestions=()=>{request={...request,questions:[{...q,question:'Updated question — demo data'}]};render()};
    window.clearCard=()=>{request={...request,questions:[]};render()};window.renderCase();
  `, resolveDir: root + '/apps/desktop', loader: 'tsx' }, bundle: true, conditions: ['style'], platform: 'browser', format: 'iife', outfile: dir + '/app.js', jsx: 'automatic', loader: { '.woff2': 'file', '.woff': 'file', '.png': 'file', '.svg': 'file' } });
  const cssPath = path.join(dir, 'app.css');
  const compiled = await compile(fs.readFileSync(cssPath, 'utf8'));
  fs.writeFileSync(cssPath, compiled.build([]));
  // Optionally retain a shipped renderer's exact reset/cascade; overlay only the
  // owned rich-choice rules. Never edit or launch the installed application.
  let styles = '<link rel="stylesheet" href="app.css">';
  if (process.env.ASTERDESK_PRODUCTION_CSS) {
    fs.copyFileSync(process.env.ASTERDESK_PRODUCTION_CSS, path.join(dir, 'production.css'));
    const messages = fs.readFileSync(root + '/packages/chat-ui/src/messages.css', 'utf8');
    fs.writeFileSync(path.join(dir, 'choice-fix.css'), messages.slice(messages.indexOf('/* Rich choices:')));
    styles = '<link rel="stylesheet" href="production.css"><link rel="stylesheet" href="choice-fix.css">';
  }
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Choice card · isolated production fixture</title>' + styles + '<style>#fixture-shell{position:relative;height:100%;padding:24px}#root{height:auto;background:transparent}#clip{transform:translateZ(0)}</style><main id="fixture-shell" class="assistant-conversation"><p>Choice comparison · demo data</p><button id="background">Background control</button><div id="clip" class="composer-dock composer-dock-docked"><div id="root" class="composer-stack"></div></div></main><script src="app.js"></script></html>');
  // Exercise the real remote adapter too, with the production mobile host CSS (no live connection script).
  await build({ entryPoints: [root + '/packages/remote-web/src/mobile-client.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: dir + '/mobile-host.cjs' });
  const hostHtml = require(path.join(dir, 'mobile-host.cjs')).mobileClientHtml({ appVersion: 'fixture', subprotocol: 'fixture' });
  const hostStyles = [...hostHtml.matchAll(/<style[^>]*>[\s\S]*?<\/style>/g)].map(match => match[0]).join('\n');
  await build({ stdin: { contents: `
    import {renderInteractions} from '${root}/packages/remote-web/browser/transcript';
    window.answers=[];
    renderInteractions(document.getElementById('interactionStack'), {item:{key:'remote-demo',type:'question',request:{id:'remote-demo',questions:[{question:'选择一个方案（演示数据）',options:['方案 A','方案 B'],optionDetails:[{option:'方案 A',description:'共享选择卡片：先比较，再选择，最后提交。仅表示偏好，不授权执行操作。',imageUrl:'https://fixture.invalid/a.png',facts:[{label:'状态',value:'演示数据，尚未核实'}]},{option:'方案 B',description:'另一个可供比较的通用方案。'}]}]}},queued:0,busy:false,connected:true,resolve:async payload=>{window.answers.push(payload);return true},onError:error=>{throw error}});
  `, resolveDir: root + '/packages/remote-web', loader: 'tsx' }, alias: { '@asterdesk/chat-ui/transcript': root + '/packages/chat-ui/src/transcript.tsx' }, bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: dir + '/remote.js' });
  fs.writeFileSync(path.join(dir, 'remote.html'), '<!doctype html><html data-theme="light"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Remote choices · demo data</title>' + hostStyles + '<link rel="stylesheet" href="remote.css"><main><p>Remote · 演示数据</p><div id="interactionStack"></div></main><script src="remote.js"></script></html>');
  const browser = await chromium.launch({ headless: true, executablePath: process.env.ASTERDESK_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  const results = [];
  try {
    const page = await browser.newPage(), errors = [], imageRequests = []; let images = 0, holdImage;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('https://fixture.invalid/**', async route => {
      if (route.request().url().endsWith('.png')) {
        images++;
        imageRequests.push({ url: route.request().url(), referer: route.request().headers().referer });
        if (holdImage) await holdImage;
      }
      if (route.request().url().includes('broken')) return route.abort();
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320" viewBox="0 0 640 320"><rect width="640" height="320" fill="#dbeafe"/><rect x="80" y="64" width="480" height="192" rx="24" fill="#2563eb"/><text x="320" y="172" font-family="sans-serif" font-size="32" text-anchor="middle" fill="white">Plan A · Demo image</text></svg>' });
    });
    const button = name => page.getByRole('button', { name, exact: true });
    const open = async () => {
      await page.locator('.asktool-stack-front').click(); await page.getByRole('dialog').waitFor();
      await page.locator('dialog').evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
    };
    const fresh = async mode => { await page.evaluate(mode => window.renderCase(mode), mode); await page.waitForFunction(() => !document.querySelector('dialog')); };
    const answers = () => page.evaluate(() => window.answers);
    const reachable = locator => locator.evaluate(e => {
      const r = e.getBoundingClientRect(), d = e.closest('dialog').getBoundingClientRect();
      return r.top >= Math.max(0, d.top) && r.bottom <= Math.min(innerHeight, d.bottom) &&
        r.left >= d.left && r.right <= d.right && e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    });
    const checkLayout = async ({ compact = false } = {}) => {
      await page.locator('dialog').evaluate(e => { e.scrollTop = 0; });
      const layout = await page.evaluate(() => {
        const dialog = document.querySelector('dialog'), detail = document.querySelector('.asktool-candidate-detail'), footer = document.querySelector('.asktool-dialog-footer');
        const d = dialog.getBoundingClientRect(), f = footer.getBoundingClientRect(), c = detail.getBoundingClientRect();
        const arrows = [...dialog.querySelectorAll('.asktool-candidate-nav > button')].map(e => e.getBoundingClientRect());
        const image = detail.querySelector('.asktool-choice-image'), copy = detail.querySelector('.asktool-choice-copy');
        const i = image?.getBoundingClientRect(), text = copy?.getBoundingClientRect();
        const nested = [...dialog.querySelectorAll('.asktool-candidate-detail, .asktool-choice-content, .asktool-choice-copy, .asktool-dialog-footer, h2')];
        return { x: d.x, right: d.right, y: d.y, bottom: d.bottom, footerBottom: f.bottom, footerTop: f.top,
          detailBottom: c.bottom, width: innerWidth, height: innerHeight,
          outerScroll: dialog.scrollHeight > dialog.clientHeight,
          nestedOverflow: nested.some(e => e.scrollHeight > e.clientHeight + (e === detail ? 0 : 1) || getComputedStyle(e).overflowY !== 'visible'),
          hasImage: !!image, twoColumns: !!i && i.right <= text.left && Math.abs(i.top - text.top) <= 1,
          stacked: !!i && i.bottom <= text.top,
          imageFit: image?.querySelector('img') ? getComputedStyle(image.querySelector('img')).objectFit : null,
          sideNavigation: arrows.length === 2 && arrows[0].right <= c.left && arrows[1].left >= c.right && arrows.every(a => a.top >= c.top && a.bottom <= c.bottom),
          headerChildren: [...dialog.querySelector('.asktool-dialog-heading').children].map(e => e.tagName),
          overflow: [dialog, ...nested].some(e => e.scrollWidth > e.clientWidth + 1),
          pageOverflow: document.documentElement.scrollWidth > innerWidth,
          background: getComputedStyle(dialog).backgroundColor, type: getComputedStyle(dialog.querySelector('h2')).fontSize,
          border: getComputedStyle(dialog.querySelector('.asktool-option')).borderTopWidth };
      });
      assert.ok(layout.x >= 0 && layout.right <= layout.width && layout.y >= 0 && layout.bottom <= layout.height + 1, JSON.stringify(layout));
      assert.ok(Math.abs((layout.x + layout.right) / 2 - layout.width / 2) <= 1 && Math.abs((layout.y + layout.bottom) / 2 - layout.height / 2) <= 1, 'viewport centered: ' + JSON.stringify(layout));
      assert.ok(layout.detailBottom <= layout.footerTop + 1, 'natural content never overlaps footer');
      assert.equal(layout.nestedOverflow, false, 'no nested scrolling or clipping: ' + JSON.stringify(layout));
      if (compact && layout.width >= 930 && layout.height >= 575) assert.equal(layout.outerScroll, false, 'typical details fit without scrolling: ' + JSON.stringify(layout));
      if (layout.hasImage) assert.equal(layout.width >= 680 ? layout.twoColumns : layout.stacked, true, JSON.stringify(layout));
      if (layout.imageFit) assert.equal(layout.imageFit, 'contain');
      assert.equal(layout.sideNavigation, true, JSON.stringify(layout));
      assert.deepEqual(layout.headerChildren, ['H2', 'BUTTON'], 'question and close only; no top navigation strip');
      assert.equal(layout.overflow, false); assert.equal(layout.pageOverflow, false);
      assert.notEqual(layout.background, 'rgba(0, 0, 0, 0)');
      for (const control of await page.locator('dialog .asktool-dialog-footer button').all()) {
        await control.scrollIntoViewIfNeeded(); assert.equal(await reachable(control), true, await control.innerText());
      }
      if (layout.outerScroll) assert.ok(await page.locator('dialog').evaluate(e => e.scrollTop > 0), 'footer reached using whole-dialog scroll');
      return layout;
    };
    for (const [width, height] of [[1311, 800], [930, 575], [390, 600], [700, 320]]) for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width, height });
      const before = images;
      await page.goto('file:///' + dir.replaceAll('\\', '/') + '/index.html');
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      await page.locator('.asktool-stack-front').waitFor();
      await page.evaluate(() => window.renderCase('inline'));
      await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).waitFor();
      assert.equal(await page.locator('dialog, img, .asktool-stack-front').count(), 0);
      assert.equal(images, before, 'ordinary inline choices never load rich images');
      await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).click();
      const readable = await button('Submit answers').evaluate(button => {
        // Message bubble overrides must never determine the action's contrast.
        const card = button.closest('.asktool-card');
        card.style.setProperty('--appearance-user-bg', 'white');
        card.style.setProperty('--appearance-user-fg', 'white');
        const { color, backgroundColor } = getComputedStyle(button);
        card.style.removeProperty('--appearance-user-bg');
        card.style.removeProperty('--appearance-user-fg');
        return color !== backgroundColor;
      });
      assert.ok(readable, 'submit text must remain visible with custom bubble colors');
      await button('Submit answers').click();
      assert.deepEqual(await answers(), [[['Plan A · Guided']]]);
      await page.evaluate(() => window.renderCase('single'));
      await page.locator('.asktool-stack-front').waitFor();
      assert.equal(await page.locator('dialog, img, .asktool-choice-content').count(), 0);
      assert.equal(await page.locator('.asktool-stack-layer').count(), 2);
      assert.ok((await page.locator('.asktool-card').boundingBox()).height < 260);
      const preview = await page.locator('.asktool-card').boundingBox(), stack = await page.locator('.composer-stack').boundingBox();
      assert.ok(Math.abs(preview.width - stack.width) <= 1 && Math.abs(preview.x - stack.x) <= 1, 'collapsed preview fills the composer instead of a left-aligned 520px cap');
      await page.screenshot({ path: path.join(dir, `collapsed-${width}-${theme}.png`) });
      assert.equal(images, before, 'collapsed stack never requests images');
      await open();
      await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
      assert.equal(images, before + 1, 'only the visible image is requested on open');
      assert.equal(imageRequests.at(-1).url, 'https://fixture.invalid/a.png');
      assert.equal(await page.locator('img').count(), 1);
      assert.equal(await page.locator('img').getAttribute('referrerpolicy'), 'no-referrer');
      assert.equal(await button('Load image').count(), 0);
      assert.deepEqual(await answers(), []);
      assert.equal(await button('Previous choice').isDisabled(), true);
      assert.equal(await page.evaluate(() => document.activeElement.className), 'asktool-dialog-close');
      assert.equal(await page.evaluate(() => document.body.style.overflow), 'hidden');
      await page.evaluate(() => document.getElementById('background').focus());
      assert.equal(await page.evaluate(() => document.activeElement.id === 'background'), false);
      await page.keyboard.press('Shift+Tab'); assert.equal(await button('Submit answers').evaluate(e => e === document.activeElement), true);
      await page.keyboard.press('Tab'); assert.equal(await button('Close choices').evaluate(e => e === document.activeElement), true);
      assert.notEqual(await button('Close choices').evaluate(e => getComputedStyle(e).outlineStyle), 'none');
      assert.equal(images, before + 1); assert.deepEqual(await answers(), []);
      const link = page.getByRole('link', { name: 'View source' });
      assert.equal(await link.getAttribute('target'), '_blank'); assert.equal(await link.getAttribute('rel'), 'noopener noreferrer');
      await link.evaluate(e => e.addEventListener('click', event => event.preventDefault())); await link.click();
      assert.equal(await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).getAttribute('aria-checked'), 'false');
      await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).click(); assert.deepEqual(await answers(), []);
      results.push({ width, height, theme, layout: await checkLayout({ compact: true }) });
      await page.locator('.asktool-candidate-detail').evaluate(e => { e.scrollTop = 0; e.closest('dialog').scrollTop = 0; });
      await page.screenshot({ path: path.join(dir, `dialog-${width}-${theme}.png`) });
      await button('Submit answers').focus();
      assert.equal(await button('Submit answers').evaluate(e => e === document.activeElement), true);
      await page.keyboard.press('ArrowRight');
      await page.getByRole('heading', { name: 'Plan B · Independent', exact: true }).waitFor();
      assert.equal(await page.locator('.asktool-candidate-detail').count(), 1);
      await page.getByText('Image unavailable', { exact: true }).waitFor();
      const focusAfterNavigation = await page.evaluate(() => {
        const active = document.activeElement, rect = active.getBoundingClientRect(), dialog = active.closest('dialog');
        const bounds = dialog?.getBoundingClientRect();
        return { heading: active.matches('.asktool-candidate-detail h3'), tabIndex: active.tabIndex,
          visible: !!bounds && rect.bottom > Math.max(0, bounds.top) && rect.top < Math.min(innerHeight, bounds.bottom) &&
            rect.right > Math.max(0, bounds.left) && rect.left < Math.min(innerWidth, bounds.right), scrollTop: dialog?.scrollTop };
      });
      assert.deepEqual(focusAfterNavigation, { heading: true, tabIndex: -1, visible: true, scrollTop: 0 }, 'footer focus is repaired after navigating to oversized content');
      assert.deepEqual(await answers(), [], 'focus repair never submits');
      results.push({ width, height, theme, footerFocusNavigation: focusAfterNavigation });
      assert.equal(images, before + 2, 'navigation automatically requests only the next image');
      assert.equal(imageRequests.at(-1).url, 'https://fixture.invalid/broken.png');
      assert.equal(await button('Load image').count(), 0);
      assert.equal(await page.getByRole('radio', { name: 'Plan B · Independent', exact: true }).getAttribute('aria-checked'), 'false');
      assert.deepEqual(await answers(), []);
      assert.match(await page.locator('.asktool-choice-content p').innerText(), /A flexible alternative/);
      assert.equal(await page.locator('.asktool-choice-content dd').count(), 6);
      assert.equal(await button('Submit answers').isEnabled(), true);
      await button('Next choice').click(); assert.equal(await button('Next choice').isDisabled(), true);
      assert.equal(await page.locator('.asktool-candidate-detail').evaluate(e => e === document.activeElement), true);
      const shortLayout = await page.locator('dialog').evaluate(e => ({ height: e.getBoundingClientRect().height, detailHeight: e.querySelector('.asktool-candidate-nav').getBoundingClientRect().height, scroll: e.scrollHeight > e.clientHeight, images: e.querySelectorAll('img').length }));
      assert.equal(shortLayout.images, 0);
      if (width >= 930) { assert.ok(shortLayout.detailHeight < 100, 'short no-image candidate stays content-sized'); assert.equal(shortLayout.scroll, false); }
      results.push({ width, height, theme, shortNoImage: shortLayout });
      await button('Submit answers').focus();
      await page.keyboard.press('ArrowLeft'); const longHeading = page.getByRole('heading', { name: 'Plan B · Independent', exact: true }); await longHeading.waitFor();
      assert.equal(await longHeading.evaluate(e => e === document.activeElement), true, 'left navigation repairs hidden footer focus too');
      assert.equal(await reachable(longHeading), true);
      assert.deepEqual(await answers(), []);
      await button('Close choices').focus();
      await page.keyboard.press('ArrowLeft'); await page.getByRole('heading', { name: 'Plan A · Guided', exact: true }).waitFor();
      assert.equal(await button('Close choices').evaluate(e => e === document.activeElement), true, 'visible focus is not moved');
      await page.keyboard.press('ArrowRight'); await longHeading.waitFor();
      assert.equal(await button('Close choices').evaluate(e => e === document.activeElement), true, 'visible close focus survives long candidate');
      results.push({ width, height, theme, long: true, layout: await checkLayout() });
      assert.ok(await page.locator('dialog').evaluate(e => e.scrollHeight > e.clientHeight), 'genuinely long content scrolls at dialog level');
      await page.locator('.asktool-candidate-detail').evaluate(e => { e.scrollTop = e.scrollHeight; });
      assert.equal(await page.locator('.asktool-candidate-detail').evaluate(e => e.scrollTop), 0, 'detail is not a scroll container');
      await page.screenshot({ path: path.join(dir, `long-detail-${width}-${theme}.png`) });
      await page.keyboard.press('Escape'); assert.equal(await page.locator('dialog').count(), 0);
      assert.equal(await page.locator('.asktool-stack-front').evaluate(e => e === document.activeElement), true);
      assert.equal(await page.evaluate(() => document.body.style.overflow), ''); assert.deepEqual(await answers(), []);
      await open(); await page.getByRole('heading', { name: 'Plan B · Independent', exact: true }).waitFor();
      await page.getByText('Image unavailable', { exact: true }).waitFor();
      assert.equal(images, before + 2, 'closing/reopening and revisiting a failed image never retries it');
      await button('Previous choice').click();
      assert.equal(await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).getAttribute('aria-checked'), 'true');
      assert.equal(await page.locator('img').count(), 1, 'current image remains inline after candidate changes');
      await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
      await button('Close choices').click();
      const beforeReopen = images;
      assert.equal(await page.locator('img').count(), 0);
      await open(); await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
      assert.equal(imageRequests.slice(beforeReopen).every(request => request.url === 'https://fixture.invalid/a.png'), true);
      assert.equal(await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).getAttribute('aria-checked'), 'true');
      assert.deepEqual(await answers(), []);
      await button('Submit answers').click(); assert.deepEqual(await answers(), [[['Plan A · Guided']]]);
      assert.equal(await button('Submitting…').isDisabled(), true);
      for (const mode of ['six', 'multi', 'custom']) {
        await fresh(mode); await open();
        await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
        if (mode === 'multi') await page.getByRole('checkbox', { name: 'Plan A · Guided', exact: true }).click();
        if (mode === 'custom') {
          await page.getByRole('radio', { name: 'Enter another answer', exact: true }).click();
          await page.getByRole('textbox').fill('A custom demo approach');
        }
        results.push({ width, height, theme, mode, layout: await checkLayout({ compact: mode === 'six' }) });
        await page.locator('dialog').evaluate(e => { e.scrollTop = 0; });
        await page.screenshot({ path: path.join(dir, `${mode}-${width}-${theme}.png`) });
        await button('Close choices').click();
      }
    }
    await fresh('multi'); await open();
    await page.getByRole('checkbox', { name: 'Plan A · Guided', exact: true }).click();
    await button('Next choice').click(); await page.getByRole('checkbox', { name: 'Plan B · Independent', exact: true }).click();
    await button('Previous choice').click(); assert.equal(await page.getByRole('checkbox', { name: 'Plan A · Guided', exact: true }).getAttribute('aria-checked'), 'true');
    await button('Submit answers').click(); assert.deepEqual(await answers(), [[['Plan A · Guided', 'Plan B · Independent']]]);
    for (const mode of ['single', 'legacy']) {
      await fresh(mode); if (mode === 'single') await open();
      if (mode === 'single') await page.getByRole('radio', { name: 'Enter another answer', exact: true }).click();
      await page.getByRole('textbox').fill('My approach'); await page.getByRole('textbox').press('ArrowRight');
      if (mode === 'single') await page.getByRole('heading', { name: 'Plan A · Guided', exact: true }).waitFor();
      await page.getByRole('textbox').press('Enter'); assert.deepEqual(await answers(), [[['My approach']]]);
    }
    await fresh('questions'); await open(); await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).click(); await button('Next').click();
    await open(); await button('Back').click(); await open();
    assert.equal(await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).getAttribute('aria-checked'), 'true');
    await button('Next').click(); await open(); await button('Skip').click(); assert.deepEqual(await answers(), [[['Plan A · Guided'], null]]);
    await fresh('single'); await button('Decline all').click(); assert.deepEqual(await answers(), [[null]]);
    await fresh('single'); await open(); await page.getByRole('dialog').getByRole('button', { name: 'Decline all', exact: true }).click(); assert.deepEqual(await answers(), [[null]]);
    await fresh('readOnly'); const beforeDisabled = images;
    await page.evaluate(() => window.setDisabled(true)); assert.equal(await page.locator('.asktool-stack-front').isDisabled(), true);
    assert.equal(await page.locator('img').count(), 0); assert.equal(images, beforeDisabled);
    let releaseImage; holdImage = new Promise(resolve => { releaseImage = resolve; });
    await page.evaluate(() => window.setDisabled(false)); await open(); await page.evaluate(() => window.setDisabled(true));
    assert.equal(await button('Next choice').isDisabled(), true); assert.equal(await button('Submit answers').isDisabled(), true);
    await page.getByText('Loading image…', { exact: true }).waitFor();
    assert.equal(await page.locator('img').count(), 1, 'read-only answers do not suppress the current image');
    releaseImage(); holdImage = undefined;
    await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
    assert.equal(images, beforeDisabled + 1); assert.equal(await button('Load image').count(), 0);
    assert.deepEqual(await answers(), []);
    await page.keyboard.press('ArrowRight'); await page.getByRole('heading', { name: 'Plan A · Guided', exact: true }).waitFor(); await page.keyboard.press('Escape');
    await fresh('single'); await open(); await button('Next choice').click(); await page.evaluate(() => window.changeQuestions());
    await page.waitForFunction(() => !document.querySelector('dialog')); assert.equal(await page.evaluate(() => document.body.style.overflow), '');
    await open(); await page.getByRole('heading', { name: 'Plan A · Guided', exact: true }).waitFor();
    assert.equal(await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).getAttribute('aria-checked'), 'false');
    await fresh('single'); await open(); await page.evaluate(() => window.clearCard());
    await page.waitForFunction(() => !document.querySelector('dialog')); assert.equal(await page.evaluate(() => document.body.style.overflow), '');
    await fresh('unsafe'); await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).waitFor(); assert.equal(await page.locator('.asktool-choice-image, .asktool-choice-content a, .asktool-stack-front').count(), 0);
    await fresh('single'); await open(); await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).click();
    await page.evaluate(() => { window.failNext = true; }); await button('Submit answers').click(); await page.getByRole('alert').waitFor();
    assert.equal(await button('Submit answers').isDisabled(), false); await button('Submit answers').click(); assert.equal((await answers()).length, 2);
    await fresh('pending'); await open(); await page.getByRole('radio', { name: 'Plan A · Guided', exact: true }).click(); await button('Submit answers').dblclick({ force: true });
    assert.equal((await answers()).length, 1); await fresh('single'); await page.evaluate(() => window.settle.reject(Error('Stale request')));
    assert.deepEqual(await page.evaluate(() => window.submitErrors), []); assert.deepEqual(await answers(), []);
    await page.emulateMedia({ reducedMotion: 'reduce' }); await open();
    assert.equal(await page.locator('dialog').evaluate(e => getComputedStyle(e).animationName), 'none');
    await button('Close choices').click(); assert.equal(await page.locator('.asktool-stack-front').evaluate(e => getComputedStyle(e).transitionDuration), '0s');
    await page.setViewportSize({ width: 390, height: 600 }); await open(); await page.getByRole('radio', { name: 'Enter another answer', exact: true }).click();
    await checkLayout(); await page.screenshot({ path: path.join(dir, 'custom-390-short-dark.png') });
    // Short windows: the whole dialog scrolls; detail and actions must be physically reachable.
    for (const width of [700, 390]) {
      await page.setViewportSize({ width, height: 600 }); await fresh('single'); await open();
      await page.getByRole('radio', { name: 'Enter another answer', exact: true }).click();
      await page.getByRole('textbox').fill('Short-window answer');
      await page.setViewportSize({ width, height: 320 });
      const dialog = page.getByRole('dialog');
      const geometry = await dialog.evaluate(e => ({
        height: e.clientHeight, scrollHeight: e.scrollHeight, horizontalOverflow: e.scrollWidth > e.clientWidth,
        pageOverflow: document.documentElement.scrollWidth > innerWidth,
        detailHeight: e.querySelector('.asktool-candidate-detail').getBoundingClientRect().height,
        detailOverflow: getComputedStyle(e.querySelector('.asktool-candidate-detail')).overflowY,
      }));
      assert.ok(geometry.scrollHeight > geometry.height, JSON.stringify(geometry));
      assert.ok(geometry.detailHeight > 100, JSON.stringify(geometry));
      assert.equal(geometry.detailOverflow, 'visible');
      assert.equal(geometry.horizontalOverflow, false); assert.equal(geometry.pageOverflow, false);
      const reachable = locator => locator.evaluate(e => {
        const rect = e.getBoundingClientRect(), viewport = e.closest('dialog').getBoundingClientRect();
        const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        return rect.top >= viewport.top && rect.bottom <= viewport.bottom &&
          rect.top >= 0 && rect.bottom <= innerHeight && e.contains(document.elementFromPoint(x, y));
      });
      const description = page.locator('.asktool-choice-content p');
      await description.scrollIntoViewIfNeeded(); assert.equal(await reachable(description), true);
      await page.screenshot({ path: path.join(dir, `short-${width}x320-detail.png`) });
      await page.getByRole('textbox').scrollIntoViewIfNeeded(); assert.equal(await reachable(page.getByRole('textbox')), true);
      await button('Submit answers').scrollIntoViewIfNeeded(); assert.equal(await reachable(button('Submit answers')), true);
      assert.ok(await dialog.evaluate(e => e.scrollTop > 0));
      await page.screenshot({ path: path.join(dir, `short-${width}x320-submit.png`) });
      await button('Submit answers').click(); assert.deepEqual(await answers(), [[['Short-window answer']]]);
      results.push({ width, height: 320, customAnswer: true, detailAndSubmitReachable: true, geometry });
    }
    for (const theme of ['light', 'dark']) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
      const beforeRemote = images;
      await page.goto('file:///' + dir.replaceAll('\\', '/') + '/remote.html');
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      await page.locator('.asktool-stack-front').waitFor(); assert.match(await page.locator('.asktool-stack-front').innerText(), /展开查看选项/);
      assert.equal(images, beforeRemote, 'remote collapsed stack never requests images');
      assert.equal(await page.locator('img').count(), 0); await open();
      await page.waitForFunction(() => document.querySelector('img')?.naturalWidth > 0);
      assert.equal(images, beforeRemote + 1, 'remote opening automatically loads the visible image');
      assert.equal(await page.locator('.asktool-choice-image button').count(), 0);
      await button('下一个选项').click(); await page.getByRole('heading', { name: '方案 B', exact: true }).waitFor();
      await page.getByRole('radio', { name: '方案 B', exact: true }).click();
      assert.deepEqual(await answers(), []); assert.equal(await page.locator('dialog').evaluate(e => e.textContent.includes('askTool.')), false);
      results.push({ host: 'remote', width: 390, theme, layout: await checkLayout() });
      assert.equal(await page.getByRole('radio', { name: '方案 B', exact: true }).evaluate(e => getComputedStyle(e).borderTopWidth), '1px');
      await page.screenshot({ path: path.join(dir, `remote-dialog-390-${theme}.png`) });
      await button('关闭选项对比').click(); await page.screenshot({ path: path.join(dir, `remote-collapsed-390-${theme}.png`) });
      await open(); await button('提交答案').click(); assert.deepEqual((await answers())[0].answers, [['方案 B']]);
    }
    assert.deepEqual(errors, []);
    assert.ok(imageRequests.every(request => request.referer === undefined), 'all external image requests omit referrers');
    fs.writeFileSync(path.join(dir, 'results.json'), JSON.stringify({ results, errors, imageRequests, checks: 'keyboard, focus containment/restore, native inert background, scroll lock/cleanup, horizontal navigation, selection retention, zero collapsed image requests, automatic visible-image loading/no hidden prefetch/no referrer, image error/reopen/read-only, source isolation, single/multi/custom, next/back/skip/decline, disabled/pending/error/retry, request replacement/stale completion, reduced motion' }, null, 2));
    console.log(JSON.stringify({ viewports: 4, themes: 2, productionCss: process.env.ASTERDESK_PRODUCTION_CSS || true, results: path.join(dir, 'results.json'), errors }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exit(1); });
