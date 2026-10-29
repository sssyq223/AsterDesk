const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = process.env.ASTERDESK_TEST_ROOT;
const scratch = process.env.PI_SCRATCH_DIR;
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || path.join(scratch, 'browser-check/node_modules/playwright'));
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
(async () => {
  const css = read('apps/desktop/src/styles/chat-shell.css') + '\n' + read('apps/desktop/src/components/assistant-identity.css');
  const bubbles = read('apps/desktop/src/components/AssistantChatIdentity.tsx').match(/<p className="assistant-welcome-bubble">[^<]+<\/p>/g).join('').replaceAll('className=', 'class=');
  // Current ChatSurface has no in-flow AssistantContactHeader. The real shell
  // titlebar overlays the chat surface; do not recreate the removed spacer.
  const browser = await chromium.launch({ executablePath: process.env.ASTERDESK_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage();
    const results = [];
    for (const [width, height, zoom, theme] of [[1000,900,1,'light'],[1580,900,1.5,'light'],[560,600,1,'dark']]) {
      await page.setViewportSize({width, height});
      await page.setContent(`<html data-platform="win32"><meta charset="utf-8"><style>${css}
        :root{--ds-toolbar-height:46px;--ds-main-pane-min-width:0px;--ds-bg-primary:${theme==='dark'?'#181818':'#fff'};--ds-bg-secondary:${theme==='dark'?'#292929':'#f5f6f8'};--ds-text-primary:${theme==='dark'?'#fff':'#171717'};--text-base:14px}
        *{box-sizing:border-box}body{margin:0;font-family:Arial;background:var(--ds-bg-primary);color:var(--ds-text-primary);zoom:${zoom}}.main-pane{height:${height/zoom}px}.fixture-titlebar{position:absolute;top:0;left:0;right:0;height:var(--ds-toolbar-height);background:var(--ds-bg-primary);z-index:30;padding:12px}.fixture-composer{height:50px;border:1px solid #888;border-radius:24px}
        </style><main class="main-pane"><header class="fixture-titlebar">私人助理</header><div class="chat-surface assistant-chat-surface"><div class="home-main-content"><div class="home-scroll"><div class="home-stack-inner"><div class="empty-hero"><section class="assistant-chat-welcome">${bubbles}</section></div></div></div><div class="home-composer-wrap"><div class="fixture-composer"></div></div></div></div></main></html>`);
      const geometry = await page.evaluate(() => {
        const box = selector => { const el = document.querySelector(selector); if (!el) throw Error(selector + ': ' + document.body.innerHTML); const r = el.getBoundingClientRect();return {top:r.top,bottom:r.bottom}; };
        return {header:box('.fixture-titlebar'),first:box('.assistant-welcome-bubble'),last:box('.assistant-welcome-bubble:last-child'),composer:box('.fixture-composer')};
      });
      if (zoom === 1.5) await page.screenshot({path:path.join(scratch,'assistant-welcome-layout.png')});
      console.log(JSON.stringify({width,height,zoom,theme,...geometry}));
      assert.ok(geometry.first.top >= geometry.header.bottom + 12*zoom, 'Welcome bubble overlaps titlebar or lacks clearance');
      assert.ok(geometry.last.bottom < geometry.composer.top, 'Welcome overlaps composer');
      // Ordinary home layout must retain its centered margins and original padding.
      await page.locator('.chat-surface').evaluate(el=>el.classList.remove('assistant-chat-surface'));
      assert.equal(await page.locator('.home-stack-inner').evaluate(el=>getComputedStyle(el).paddingTop), height <= 640 ? '18px' : height <= 760 ? '24px' : '28px');
      results.push({width,height,zoom,theme});
    }
    console.log('PASS: empty assistant welcome clears titlebar; normal home unchanged.', JSON.stringify(results));
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
