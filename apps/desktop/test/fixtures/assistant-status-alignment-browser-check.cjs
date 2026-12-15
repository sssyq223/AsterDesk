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
  </style><div id="fixture"><div class="sidebar-primary-actions"><button class="sidebar-primary-action">＋ 新对话</button><div class="sidebar-assistant-entry"><button class="sidebar-primary-action">☆ <span>私人助手</span></button><div class="assistant-menu-anchor"><button class="sidebar-assistant-tasks assistant-menu-trigger" aria-expanded="false">···</button></div></div></div><div class="sidebar-body"><div class="fixture-heading">置顶⌄</div><div class="thread-item">梳理合同解析触发路径<span class="thread-item-status completed">${check}</span></div><div class="thread-item">撰写今日团队工作日报<span class="thread-item-status completed">${check}</span></div></div></div>`;
  const browser = await chromium.launch({ executablePath: process.env.ASTERDESK_BROWSER_EXECUTABLE || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 700, height: 400 } });
    await page.setContent(html);
    const measurements = [];
    for (const width of [240, 320, 420]) for (const zoom of [1, 1.25]) {
      await page.evaluate(({width, zoom}) => { document.getElementById('fixture').style.width = width + 'px'; document.getElementById('fixture').style.zoom = zoom; }, {width, zoom});
      assert.equal(await page.locator('.sidebar-assistant-entry .thread-item-status').count(),0);
      const ordinary=page.locator('.thread-item .thread-item-status');
      assert.equal(await ordinary.count(),2);
      measurements.push({width,zoom,noAssistantStatus:true});
    }
    const menu=page.locator('.assistant-menu-trigger');
    await page.locator('.sidebar-assistant-entry').hover();
    assert.equal(await menu.evaluate(e=>getComputedStyle(e).opacity),'1');
    await page.mouse.move(690,390);await menu.focus();
    assert.equal(await menu.evaluate(e=>getComputedStyle(e).opacity),'1');
    await menu.evaluate(e=>{e.setAttribute('aria-expanded','true');e.blur()});
    assert.equal(await menu.evaluate(e=>getComputedStyle(e).opacity),'1');
    await page.screenshot({path:path.join(scratch,'assistant-status-aligned.png')});
    console.log('PASS: assistant entry has no status circle; ordinary statuses and menu hover/focus remain intact. '+JSON.stringify(measurements));
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1});
