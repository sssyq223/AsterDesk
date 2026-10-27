const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = process.env.ASTERDESK_TEST_ROOT || path.resolve(__dirname, '../../../../..');
const scratch = process.env.PI_SCRATCH_DIR;
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || path.join(scratch, 'browser-check/node_modules/playwright'));
(async () => {
  const css = ['styles/chrome.css', 'styles/sessions.css', 'components/assistant-panel.css', 'components/assistant-menu.css']
    .map(file => fs.readFileSync(path.join(root, 'apps/desktop/src', file), 'utf8')).join('\n') + '\n' + fs.readFileSync(path.join(root, 'packages/chat-ui/src/sidebar.css'), 'utf8');
  const check = '<svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor"><path d="m3 8 3 3 7-7"/></svg>';
  // Production sidebar structure and CSS; isolated geometry fixture, not Electron E2E.
  const html = `<meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;font:14px 'Segoe UI',sans-serif}button{font:inherit;border:0;background:none} :root{--text-base:14px;--ds-text-primary:#172333;--ds-text-muted:#66778b;--ds-warning:#ef741f;--ds-success:#00a84a;--ds-bg-hover:#e2e8ef;--radius-full:999px;--radius-sm:6px;--ds-accent:#5480a0}
  ${css}
  #fixture{width:320px;background:#f0f4f8;padding:12px 0}.sidebar-body{overflow:visible}.thread-item{height:34px}.fixture-heading{margin:10px 8px;color:#66778b}
  </style><div id="fixture"><div class="sidebar-primary-actions"><button class="sidebar-primary-action">＋ 新对话</button><div class="sidebar-assistant-entry"><button class="sidebar-primary-action">☆ <span>私人助理</span><span class="assistant-entry-status"><span class="thread-item-status running"></span></span></button><div class="assistant-menu-anchor"><button class="sidebar-assistant-tasks assistant-menu-trigger" aria-expanded="false">···</button></div></div></div><div class="sidebar-body"><div class="fixture-heading">置顶⌄</div><div class="thread-item">梳理合同解析触发路径<span class="thread-item-status completed">${check}</span></div><div class="thread-item">撰写今日团队工作日报<span class="thread-item-status completed">${check}</span></div></div></div>`;
  const browser = await chromium.launch({ executablePath: process.env.ASTERDESK_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 400 } });
    await page.setContent(html);
    const measurements = [];
    for (const width of [240, 320, 420]) for (const zoom of [1, 1.25]) {
      await page.evaluate(({width, zoom}) => { document.getElementById('fixture').style.width = width + 'px'; document.getElementById('fixture').style.zoom = zoom; }, {width, zoom});
      for (const state of ['running', 'completed', 'failed', 'permission']) {
        await page.evaluate(({state,check}) => { const el=document.querySelector('.assistant-entry-status > span'); el.className='thread-item-status '+state; el.innerHTML=state==='completed'?check:''; }, {state,check});
        const a = await page.locator('.assistant-entry-status > span').boundingBox();
        const b = await page.locator('.thread-item .thread-item-status').first().boundingBox();
        const row = await page.locator('.sidebar-assistant-entry').boundingBox();
        assert.ok(Math.abs(a.x+a.width/2-b.x-b.width/2)<0.5, JSON.stringify({width,zoom,state,a,b}));
        assert.ok(Math.abs(a.y+a.height/2-row.y-row.height/2)<0.5);
      }
      measurements.push({width,zoom,aligned:true});
    }
    const status = page.locator('.assistant-entry-status');
    const menu = page.locator('.assistant-menu-trigger');
    await page.locator('.sidebar-assistant-entry').hover();
    assert.equal(await status.evaluate(e=>getComputedStyle(e).opacity),'0');
    assert.equal(await menu.evaluate(e=>getComputedStyle(e).opacity),'1');
    await page.mouse.move(690,390);
    await menu.focus();
    assert.equal(await status.evaluate(e=>getComputedStyle(e).opacity),'0');
    await menu.evaluate(e=>{e.setAttribute('aria-expanded','true');e.blur()});
    assert.equal(await status.evaluate(e=>getComputedStyle(e).opacity),'0');
    await menu.evaluate(e=>e.setAttribute('aria-expanded','false'));
    assert.equal(await status.evaluate(e=>getComputedStyle(e).opacity),'1');
    await page.evaluate(()=>{const f=document.getElementById('fixture');f.style.width='320px';f.style.zoom=1.25;document.querySelector('.assistant-entry-status > span').className='thread-item-status running'});
    await page.screenshot({path:path.join(scratch,'assistant-status-aligned.png')});
    console.log('PASS: status centers align in 24 width/zoom/state combinations; hover/focus/open menu does not overlap status. '+JSON.stringify(measurements));
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
