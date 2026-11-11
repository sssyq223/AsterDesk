const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_PATH);
const root = path.resolve(__dirname, '../../../..');
const assets = path.join(root, 'apps/desktop/out/renderer/assets');
// Use the built Tailwind tokens/resets, then overlay the current source styles.
const css = fs.readdirSync(assets).filter(n => /^index-.*\.css$/.test(n))
  .map(n => fs.readFileSync(path.join(assets, n), 'utf8')).join('\n') + '\n' +
  ['prose.css', 'chat-shell.css', 'chat-readability.css']
    .map(n => fs.readFileSync(path.join(root, 'apps/desktop/src/styles', n), 'utf8')).join('\n');
const clock = '<span class="tool-activity-label turn-process-label">用时 22 秒 · 5 个步骤</span>';
const prose = '<div class="message-line assistant-turn-line"><div class="assistant-turn-fragment"><div class="prose-chat"><p class="first-output">任务已完成，下面是本次修改的结果。</p><p>横线下方沿用原来用时文字到正文的间距。</p></div></div></div>';
const phase = '<div class="transcript-runtime-phase"><div class="run-activity-indicator"><span class="working-indicator-label first-output">等待模型响应</span></div></div>';
const tool = '<div class="turn-process-step" hidden></div><div class="turn-process-step"></div><div class="turn-process-step"><div class="tool-activity-group active"><button class="tool-activity-header"><span class="tool-activity-label first-output">正在运行命令</span></button></div></div>';
function turn(kind) {
  if (kind === 'waiting') return `<div class="transcript-runtime-status"><div class="transcript-runtime-timing">${clock}</div>${phase}</div>`;
  return `<article class="message-row assistant assistant-turn"><div class="message-col"><section class="turn-process ${kind === 'settled' ? '' : 'active'}" data-phase-empty="true"><button class="tool-activity-header">${clock}</button>${kind === 'tool' || kind === 'prose' ? `<div class="turn-process-body">${kind === 'tool' ? tool : `<div class="turn-process-step">${prose}</div>`}</div>` : ''}<div class="turn-process-runtime-phase" data-phase-empty="true"></div></section>${kind === 'settled' ? prose : kind === 'tail-waiting' ? phase : ''}</div></article>`;
}
(async () => {
  const browser = await chromium.launch({ headless: true, executablePath:
    process.env.ASTERDESK_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  try {
    const page = await browser.newPage();
    for (const theme of ['light', 'dark']) for (const width of [840, 420]) for (const size of [14, 18]) {
      await page.setViewportSize({ width, height: 900 });
      await page.setContent(`<style>${css}</style><style>body{margin:0;background:var(--ds-bg);padding:24px}.thread-content{width:100%;padding:0;--text-base:${size}px}.case{margin-bottom:24px}</style><main class="thread-content">${['settled', 'prose', 'tool', 'waiting', 'tail-waiting'].map(k => `<div class="case" data-kind="${k}">${turn(k)}</div>`).join('')}</main>`);
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      // The pre-divider layout: centered clock, ordinary row gap, then prose.
      // Measure it independently instead of asserting against the new CSS token.
      const originalGap = await page.evaluate(() => {
        const reference = document.querySelector('[data-kind="settled"]').cloneNode(true);
        reference.className = 'reference';
        reference.removeAttribute('data-kind');
        document.querySelector('main').append(reference);
        reference.querySelector('.turn-process > .tool-activity-header').style.marginBottom = '0px';
        const gap = reference.querySelector('.first-output').getBoundingClientRect().top -
          reference.querySelector('.turn-process-label').getBoundingClientRect().bottom;
        reference.remove();
        return gap;
      });
      const metrics = await page.evaluate(() => {
        return { rows: [...document.querySelectorAll('.case')].map(e => {
          const header = e.querySelector('.turn-process > .tool-activity-header, .transcript-runtime-timing');
          const line = getComputedStyle(header, '::after');
          return { kind: e.dataset.kind, gap: e.querySelector('.first-output').getBoundingClientRect().top - header.getBoundingClientRect().bottom,
            lineHeight: line.height, color: line.backgroundColor };
        }) };
      });
      for (const row of metrics.rows) {
        assert.ok(Math.abs(row.gap - originalGap) < 0.1, `${theme}/${width}/${size}/${row.kind}: ${row.gap} vs original elapsed-to-body gap ${originalGap}`);
        assert.equal(row.lineHeight, '1px');
        assert.notEqual(row.color, 'rgba(0, 0, 0, 0)');
      }
      if (process.env.PI_SCRATCH_DIR && width === 840 && size === 14) {
        await page.evaluate(() => document.querySelectorAll('[data-kind="prose"], [data-kind="tail-waiting"]').forEach(e => e.remove()));
        await page.screenshot({ path: path.join(process.env.PI_SCRATCH_DIR, `turn-divider-three-states-${theme}-measured.png`), clip: { x: 0, y: 0, width, height: 460 } });
      }
    }
    console.log('PASS: prose, first tool and both waiting paths match the original elapsed-to-body line-box gap in both themes, widths and font sizes');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
