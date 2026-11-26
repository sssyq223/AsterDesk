import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { loadStyles } from './helpers/styles.mjs';
import { closeFixtureBrowser } from './helpers/fixture-browser-cleanup.mjs';
import { SUBAGENT_PANEL_MAX_WIDTH, workPanelLayout } from '../src/lib/work-panel-resize.ts';

const browser = process.env.ASTERDESK_TEST_BROWSER ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';

// Exercise the rendered dock structure with the production stylesheet cascade.
// Changing its available width models the splitter's CSS width updates; there
// is no host, model, persisted session or second implementation of the layout.
test('subagent prose fills its resized dock and reflows without horizontal drift', {
  skip: !existsSync(browser), timeout: 60000,
}, async () => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'subagent-width-'));
  let child, socket, browserClosed;
  try {
    const text = '正文应随子智能体面板变宽而填充，收窄时自然换行。 The reply follows the available conversation width. '.repeat(12);
    const longPath = 'D:/workspace/' + 'long-directory-name/'.repeat(16) + 'report.md';
    const rows = `<div class="message-row user"><div class="message-col"><div class="message-bubble">检查布局，并保留主对话的提示气泡样式。 ${text.slice(0, 160)}</div></div></div>
      <article class="message-row assistant"><div class="message-col">
        <section class="turn-process"><div class="turn-process-body"><div class="turn-process-step">
          <div class="message-line assistant-turn-line"><div class="assistant-turn-fragment"><div class="prose-chat"><p class="stream">${text}</p></div></div></div>
        </div></div></section>
        <div class="message-line assistant-turn-line"><div class="assistant-turn-fragment"><div class="prose-chat">
          <p class="answer">${text}</p><ul><li><code>${longPath}</code></li></ul>
          <pre><code>${'const value = veryLongIdentifier; '.repeat(30)}</code></pre>
        </div></div></div>
      </div></article>`;
    const css = await loadStyles();
    const page = join(dir, 'test.html');
    writeFileSync(page, `<!doctype html><html data-platform="win32" data-theme="light"><meta charset="utf-8">
      <style>${css}</style><style>
        *{box-sizing:border-box}body{margin:0;font:14px/1.6 sans-serif}
        .fixture{display:flex;width:2300px;height:900px}.main-pane{width:450px;flex:none}
        .work-panel{animation:none}.subagent-detail-hero{position:static}
      </style><div class="fixture"><main class="main-pane"><div class="thread-content">${rows}</div></main>
      <aside class="work-panel" style="--work-panel-width:1100px"><div class="work-panel-viewport"><div class="work-panel-main"><div class="work-panel-body">
        <section class="subagent-panel"><div class="subagent-panel-scroll"><div><div class="subagent-detail">
          <header class="subagent-detail-hero">修复者 · 已完成</header><div class="subagent-run"><div class="subagent-run-rows is-panel-flow"><div class="subagent-transcript thread-content">${rows}</div></div></div>
        </div></div></div></section>
      </div></div></div></aside></div></html>`);
    child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
      '--remote-debugging-port=0', `--user-data-dir=${join(dir, 'profile')}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    browserClosed = new Promise(resolve => child.once('close', resolve));
    const endpoint = await new Promise((resolve, reject) => {
      let stderr = '';
      child.stderr.on('data', data => { stderr += data; const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (match) resolve(match[1]); });
      child.once('error', reject);
      child.once('exit', code => reject(new Error('Browser exited ' + code + ': ' + stderr)));
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    let id = 0;
    const pending = new Map();
    socket.on('message', raw => { const msg = JSON.parse(raw); if (msg.id) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.reject(msg.error) : p.resolve(msg.result); } });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { pending.set(++id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params, sessionId })); });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Page.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: 1250, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    const loaded = new Promise(resolve => { const listener = raw => { const msg = JSON.parse(raw); if (msg.method === 'Page.loadEventFired' && msg.sessionId === sessionId) { socket.off('message', listener); resolve(); } }; socket.on('message', listener); });
    await send('Page.navigate', { url: pathToFileURL(page).href }, sessionId);
    await loaded;
    const requests = [1100, 820, 560, 360, 560, 1100, 1800];
    const widths = requests.map(requestedPanelWidth => workPanelLayout({
      containerWidth: 2300, sidebarWidth: 0, sidebarCollapsed: true,
      requestedPanelWidth, panelMaxWidth: SUBAGENT_PANEL_MAX_WIDTH,
    }).panelWidth);
    assert.deepEqual(widths, [800, 800, 560, 360, 560, 800, 800]);
    const evaluated = await send('Runtime.evaluate', { awaitPromise: true, returnByValue: true, expression: `
      (async()=>{
        const panel=document.querySelector('.work-panel'), dock=document.querySelector('.subagent-panel-scroll');
        const transcript=dock.querySelector('.subagent-transcript'), samples=[];
        const rect=e=>e.getBoundingClientRect();
        for(const theme of ['light','dark']){
          document.documentElement.dataset.theme=theme;
          for(const width of ${JSON.stringify(widths)}){
            panel.style.setProperty('--work-panel-width',width+'px');
            await new Promise(requestAnimationFrame);
            const col=transcript.querySelector('.message-row.assistant > .message-col');
            const answer=transcript.querySelector('.answer'), stream=transcript.querySelector('.stream');
            const user=transcript.querySelector('.message-row.user > .message-col');
            const pre=transcript.querySelector('pre');
            samples.push({theme,width,band:rect(transcript).width,col:rect(col).width,
              answerWidth:rect(answer).width,answerHeight:rect(answer).height,streamWidth:rect(stream).width,
              left:rect(col).left-rect(panel).left,right:rect(panel).right-rect(col).right,
              scrollWidth:dock.scrollWidth,clientWidth:dock.clientWidth,scrollLeft:dock.scrollLeft,
              userWidth:rect(user).width,userRight:rect(transcript).right-rect(user).right,
              codeOverflows:pre.scrollWidth>pre.clientWidth,mainWidth:rect(document.querySelector('.main-pane')).width});
          }
        }
        return samples;
      })()` }, sessionId);
    assert.equal(evaluated.exceptionDetails, undefined, JSON.stringify(evaluated));
    const samples = evaluated.result.value;
    assert.equal(samples.length, 14);
    for (const sample of samples) {
      const label = `${sample.theme}/${sample.width}: ${JSON.stringify(sample)}`;
      assert.ok(Math.abs(sample.col - sample.band) < 1, 'reply must fill the available dock band: ' + label);
      assert.ok(Math.abs(sample.answerWidth - sample.band) < 1, 'settled prose must fill the band: ' + label);
      assert.ok(Math.abs(sample.streamWidth - sample.band) < 1, 'streamed prose must fill the band: ' + label);
      assert.ok(sample.left >= 15 && sample.left <= 17, 'left gutter stays fixed: ' + label);
      assert.ok(sample.right >= 15 && sample.right <= 17, 'right gutter stays fixed: ' + label);
      assert.ok(sample.scrollWidth <= sample.clientWidth + 1, 'long content must not widen the dock: ' + label);
      assert.equal(sample.scrollLeft, 0, 'resizing must not leave horizontal drift: ' + label);
      assert.ok(sample.userWidth <= Math.min(sample.band * 0.82, 600) + 1, 'shared user bubble cap: ' + label);
      assert.ok(Math.abs(sample.userRight) < 1, 'user bubble stays aligned to the same band: ' + label);
      assert.equal(sample.mainWidth, 450, 'dock styling must not change the main pane');
      assert.equal(sample.codeOverflows, true, 'long code scrolls locally');
    }
    for (const theme of ['light', 'dark']) {
      const rows = samples.filter(sample => sample.theme === theme);
      assert.ok(rows[3].answerHeight > rows[0].answerHeight, 'narrowing rewraps the reply');
      assert.equal(rows[5].answerHeight, rows[0].answerHeight, 'widening restores the original wrapping');
    }
    if (process.env.ASTERDESK_LAYOUT_SCREENSHOT) {
      const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId);
      writeFileSync(process.env.ASTERDESK_LAYOUT_SCREENSHOT, Buffer.from(data, 'base64'));
    }
    console.log('Subagent dock reflow: ' + JSON.stringify(samples));
  } finally {
    await closeFixtureBrowser(child, socket, browserClosed);
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
  }
});
