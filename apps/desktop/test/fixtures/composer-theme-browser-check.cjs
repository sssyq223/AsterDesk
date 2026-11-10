const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_PATH);
const root = process.env.ASTERDESK_TEST_ROOT || path.resolve(__dirname, '../../../..');

(async () => {
  const css = ['tokens.css', 'composer.css', 'composer-menus.css', 'theme-overrides.css']
    .map(name => fs.readFileSync(path.join(root, 'apps/desktop/src/styles', name), 'utf8')).join('\n');
  const browser = await chromium.launch({ headless: true, executablePath:
    process.env.ASTERDESK_TEST_BROWSER || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' });
  try {
    const page = await browser.newPage();
    await page.setContent(`<style>${css}</style><div class="composer-shell"><div class="composer-input" contenteditable>Draft</div></div>`);
    const colors = {};
    for (const theme of ['dark', 'light']) {
      await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
      await page.waitForTimeout(250);
      colors[theme] = await page.locator('.composer-shell').evaluate(el => getComputedStyle(el).backgroundColor);
    }
    assert.notEqual(colors.dark, colors.light);
    for (const focused of [false, true]) {
      if (focused) await page.locator('.composer-input').focus();
      for (const theme of ['dark', 'light', 'dark', 'light']) {
        const result = await page.evaluate(async theme => {
          const shell = document.querySelector('.composer-shell');
          document.documentElement.dataset.theme = theme;
          const immediate = getComputedStyle(shell).backgroundColor;
          await new Promise(requestAnimationFrame);
          return { immediate, nextFrame: getComputedStyle(shell).backgroundColor,
            transitions: shell.getAnimations().map(a => a.transitionProperty) };
        }, theme);
        assert.equal(result.immediate, colors[theme], `${theme}, focused=${focused}: same style update`);
        assert.equal(result.nextFrame, colors[theme], `${theme}: next painted frame`);
        assert.ok(!result.transitions.includes('background-color'));
      }
    }
    console.log('PASS: composer surface switches immediately in both directions, focused and unfocused');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
