const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const root = process.env.ASTERDESK_TEST_ROOT || path.resolve(__dirname, '../../../..');
const scratch = process.env.PI_SCRATCH_DIR;
if (!scratch || !process.env.ASTERDESK_PLAYWRIGHT_PATH) throw Error('Set PI_SCRATCH_DIR and ASTERDESK_PLAYWRIGHT_PATH');
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_PATH);
const vite = require.resolve('vite', { paths: [path.join(root, 'apps/desktop')] });
const { build } = require(require.resolve('esbuild', { paths: [path.dirname(vite)] }));

(async () => {
  const dir = path.join(scratch, 'composer-overflow');
  fs.mkdirSync(dir, { recursive: true });
  const source = fs.readFileSync(path.join(root, 'apps/desktop/src/components/Composer.tsx'), 'utf8');
  // Run the production auto-grow effects, not a parallel height algorithm.
  const sizing = source.slice(source.indexOf('  const textareaMetricsRef'), source.indexOf('  const activeSession = sessions.find'));
  assert.ok(sizing.includes('el.style.height ='));
  const model = path.join(root, 'apps/desktop/src/features/chat/composer/model').replaceAll('\\', '/');
  const script = `import React,{useLayoutEffect,useRef,useState} from 'react';
import {createRoot} from 'react-dom/client';
import {COMPOSER_MAX_VISIBLE_ROWS,COMPOSER_MIN_HEIGHT_PX,cssPixels} from '${model}';
function Fixture(){const ref=useRef<HTMLDivElement>(null),[value,setValue]=useState('');
 const variant='docked',assistant=false;window.setDraft=setValue;
 useLayoutEffect(()=>{ref.current!.textContent=value},[value]);
 ${sizing}
 return <div className="composer-shell"><div className="composer-input-wrap"><div className="composer-input-stage"><div className="composer-input" contentEditable suppressContentEditableWarning ref={ref}/></div></div><div id="toolbar">Toolbar</div></div>;
}createRoot(document.getElementById('root')!).render(<Fixture/>);`;
  await build({ stdin: { contents: script, loader: 'tsx', resolveDir: path.join(root, 'apps/desktop') },
    bundle: true, platform: 'browser', format: 'iife', jsx: 'automatic', outfile: path.join(dir, 'app.js') });
  const css = fs.readFileSync(path.join(root, 'apps/desktop/src/styles/composer.css'), 'utf8');
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><style>
  :root{--font-composer:Arial,sans-serif;--text-base:16px;--leading-body:24px;--font-weight-normal:400}
  ${css}
  body{margin:0}#outer{height:600px;overflow:auto}#root{width:960px;margin:30px}#toolbar{height:40px}
  </style><div id="outer"><div id="root"></div><div style="height:2000px"></div></div><script src="app.js"></script>`);
  const browser = await chromium.launch({ headless: true, executablePath: process.env.ASTERDESK_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 850 } });
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto(pathToFileURL(path.join(dir, 'index.html')).href);
    await page.waitForFunction(() => typeof window.setDraft === 'function');
    const input = page.locator('.composer-input');
    const set = async text => { await page.evaluate(text => window.setDraft(text), text); await page.waitForFunction(text => document.querySelector('.composer-input').textContent === text, text); };
    const scroll = async label => {
      const before = await input.evaluate(el => { el.scrollTop=0;return {height:el.clientHeight,content:el.scrollHeight,overflow:getComputedStyle(el).overflowY}; });
      assert.ok(before.content > before.height, `${label}: fixture must overflow`);
      assert.equal(before.overflow, 'auto', `${label}: clipped editor must scroll`);
      await input.hover(); await page.mouse.wheel(0, 1200);
      await page.waitForFunction(() => document.querySelector('.composer-input').scrollTop > 0);
      await input.evaluate(el => {el.scrollTop=el.scrollHeight;});
      const end = await input.evaluate(el => ({top:el.scrollTop,height:el.clientHeight,content:el.scrollHeight}));
      assert.ok(end.content-end.top-end.height <= 1, `${label}: last line is reachable`);
      const outer = await page.locator('#outer').evaluate(el => el.scrollTop);
      await page.mouse.wheel(0, 600); await page.waitForTimeout(100);
      assert.equal(await page.locator('#outer').evaluate(el=>el.scrollTop), outer, `${label}: wheel stays inside the editor`);
      await page.mouse.wheel(0, -1200);
      await page.waitForFunction(top=>document.querySelector('.composer-input').scrollTop < top,end.top);
    };
    for (const theme of ['light','dark']) {
      await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
      await set(Array.from({length:7},(_,i)=>`Line ${i+1}`).join('\n'));
      await scroll(`${theme}: seven lines plus padding`);
      await set(Array.from({length:40},(_,i)=>`Long draft ${i+1}`).join('\n'));
      await scroll(`${theme}: long pasted draft`);
      await set('A wrapped draft with enough words to fill several lines. '.repeat(8));
      await page.locator('#root').evaluate(el=>el.style.width='280px');
      await scroll(`${theme}: width changes without editing`);
      await page.locator('#root').evaluate(el=>el.style.width='960px');
      await set('Short draft');
      assert.equal(await input.evaluate(el=>el.scrollHeight<=el.clientHeight),true,'short draft shrinks without overflow');
    }
    assert.deepEqual(errors, []);
    console.log('PASS: native wheel up/down, last-line reachability, nested scroll containment, seven-line padding boundary, long drafts, width-only reflow and shrink in both themes');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
