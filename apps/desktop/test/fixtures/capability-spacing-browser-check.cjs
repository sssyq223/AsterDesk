// Isolated renderer regression: real pages, store, controls, i18n and full CSS.
// Only the host API is replaced with demo data; no desktop/profile is launched.
// ASTERDESK_PLAYWRIGHT_PATH points to an installed Playwright module.
// Outputs (including the preview HTML) stay under PI_SCRATCH_DIR.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '../../../..');
const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, 'PI_SCRATCH_DIR is required');
const resolve = (id) => require.resolve(id, { paths: [path.join(root, 'apps/desktop'), path.join(root, 'packages/remote-web')] });
const { build } = require(resolve('esbuild'));
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_PATH || 'playwright');

(async () => {
  const apiFixture = `
    import { fallbackBuiltinDefinitions } from '@asterdesk/shared';
    const description = 'Demo data · ' + '这是一段用于检查窄窗口布局的很长说明，开关与操作应保持原来的尺寸。'.repeat(8);
    const row = {id:'demo',name:'Demo capability / 长名称布局检查',label:'Demo MCP / 长名称布局检查',description,enabled:true,scope:{},tools:[],transport:'http',url:'https://example.invalid/demo',path:'/demo/fixture.md'};
    window.fixtureCalls = [];
    window.fixtureLoading = false;
    window.fixtureEmpty = false;
    window.fixtureRejectToggle = false;
    const list = async (data) => {
      if (window.fixtureLoading) await new Promise(resolve => { window.releaseFixture = resolve; });
      return data;
    };
    const toggle = async (...args) => {
      window.fixtureCalls.push(args);
      if (window.fixtureRejectToggle) throw Error('Demo toggle failure');
      return {};
    };
    export const api = new Proxy({
      onPluginChanged: () => () => {}, onHostStatus: () => () => {},
      onPluginChanged: () => () => {}, onHostStatus: () => () => {},
      listProjects: async () => ({projects:[{id:'demo',name:'Demo project',path:'/demo/project'}]}),
      listUserSubagents: () => list({subagents:[]}),
      subagentCatalog: async () => ({builtins:window.fixtureEmpty ? [] : fallbackBuiltinDefinitions().map(x=>({...x,description,enabled:true}))}),
      listUserSkills: ({level}) => list({skills:level==='global' && !window.fixtureEmpty ? [row,{...row,id:'off',name:'Disabled demo',enabled:false}] : []}),
      listMcpServers: ({level}) => list({servers:level==='global' && !window.fixtureEmpty ? [row,{...row,id:'off',label:'Disabled demo',enabled:false}] : [],statuses:[]}),
      setBuiltinSubagentEnabled:toggle,setUserSkillEnabled:toggle,setMcpServerEnabled:toggle,
    }, {get(target,key) { if(key in target) return target[key]; return () => { throw Error('Unexpected fixture API: '+String(key)); }; }});
  `;
  const entry = `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import i18n from 'i18next';
    import { initReactI18next } from 'react-i18next';
    import { en, zhCN } from '@asterdesk/i18n';
    import { AgentSubagentsPage } from './apps/desktop/src/components/settings/AgentSubagentsPage';
    import { AgentSkillsPage } from './apps/desktop/src/components/settings/AgentSkillsPage';
    import { AgentMcpPage } from './apps/desktop/src/components/settings/AgentMcpPage';
    await i18n.use(initReactI18next).init({lng:'zh-CN',fallbackLng:'en',resources:{en:{translation:en},'zh-CN':{translation:zhCN}},interpolation:{escapeValue:false}});
    const root = createRoot(document.getElementById('fixture-root'));
    let version = 0;
    window.showFixture = (kind) => {
      root.render(<div className="settings-shell settings-shell-full" key={++version}>
        <aside className="settings-nav"><p>Demo data · 间距回归</p></aside>
        <main className="settings-content"><div className="settings-content-inner">
          <h1 className="settings-title">{{subagents:'子智能体',skills:'技能',mcp:'MCP'}[kind]}</h1>
          {kind==='subagents' ? <AgentSubagentsPage settings={{allowSubagents:true}} saveSettings={async()=>{}}/> : kind==='skills' ? <AgentSkillsPage/> : <AgentMcpPage/>}
        </div></main>
      </div>);
    };
    window.showFixture('subagents');
  `;
  const bundle = await build({
    absWorkingDir: root, stdin: { contents: entry, resolveDir: root, loader: 'tsx' },
    bundle: true, platform: 'browser', format: 'esm', jsx: 'automatic', write: false,
    nodePaths: [path.join(root, 'apps/desktop/node_modules')],
    plugins: [{ name: 'host-api-fixture', setup(b) {
      b.onResolve({ filter: /\/lib\/api$/ }, () => ({ path: 'api', namespace: 'fixture' }));
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: apiFixture, loader: 'ts', resolveDir: path.join(root, 'apps/desktop') }));
    } }],
  });
  const { build: viteBuild } = await import(pathToFileURL(resolve('vite')));
  const { default: tailwind } = await import(pathToFileURL(resolve('@tailwindcss/vite')));
  const output = await viteBuild({
    configFile: false, root: path.join(root, 'apps/desktop'), plugins: [tailwind()],
    build: { write: false, outDir: path.join(scratch, 'settings-spacing-build'),
      rollupOptions: { input: path.join(root, 'apps/desktop/src/styles/globals.css') } },
  });
  const css = output.output.filter(x => x.fileName.endsWith('.css')).map(x => x.source).join('\n');
  const html = `<!doctype html><html lang="zh-CN" data-theme="light"><meta charset="utf-8"><title>Demo data · capability spacing</title><style>${css}</style><body><div id="fixture-root" style="height:100vh"></div><script type="module">${bundle.outputFiles[0].text.replaceAll('</script', '<\\/script')}</script></body></html>`;
  const htmlPath = path.join(scratch, 'settings-spacing-preview.html');
  fs.writeFileSync(htmlPath, html);
  const browser = await chromium.launch({ headless: true, ...(process.env.ASTERDESK_BROWSER_PATH ? { executablePath: process.env.ASTERDESK_BROWSER_PATH } : {}) });
  const measurements = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });
    const errors = [];
    page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
    await page.goto(pathToFileURL(htmlPath).href);
    await page.waitForFunction(() => !!window.showFixture);
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      for (const width of [1440, 1000, 720]) {
        await page.setViewportSize({ width, height: 1000 });
        for (const kind of ['subagents', 'skills', 'mcp']) {
          await page.evaluate(kind => window.showFixture(kind), kind);
          await page.locator('.agent-capability-row').first().waitFor();
          const geometry = await page.evaluate(() => {
            const panel = document.querySelector('.agent-capability-panel');
            const list = panel.querySelector('.agent-capability-list');
            const bounds = panel.getBoundingClientRect();
            const style = getComputedStyle(panel);
            const rows = [...panel.querySelectorAll('.agent-capability-row')];
            const groups = [...panel.querySelectorAll('.agent-capability-group')];
            return {
              padding: style.padding,
              inset: list.getBoundingClientRect().left - bounds.left - parseFloat(style.borderLeftWidth),
              headerGaps: groups.map(g => g.nextElementSibling.getBoundingClientRect().top - g.getBoundingClientRect().bottom),
              groupGaps: groups.slice(1).map(g => g.getBoundingClientRect().top - g.previousElementSibling.getBoundingClientRect().bottom),
              listGap: getComputedStyle(list).gap,
              overflow: document.documentElement.scrollWidth > innerWidth || [...document.querySelectorAll('.settings-content, .agent-capability-panel, .agent-capability-row')].some(el => el.scrollWidth > el.clientWidth + 1),
              actionsFit: rows.every(row => {
                const copy = row.querySelector('.agent-capability-copy').getBoundingClientRect();
                const actions = row.querySelector('.agent-capability-row-actions').getBoundingClientRect();
                const toggle = row.querySelector('[role="switch"]').getBoundingClientRect();
                return copy.right <= actions.left && actions.right <= row.getBoundingClientRect().right && toggle.width >= 30;
              }),
            };
          });
          measurements.push({ theme, width, kind, ...geometry });
          await page.screenshot({ path: path.join(scratch, `settings-spacing-${kind}-${theme}-${width}.png`), fullPage: true });
          assert.equal(geometry.padding, '16px');
          assert.equal(geometry.inset, 16);
          assert.deepEqual(geometry.headerGaps, geometry.headerGaps.map(() => 12));
          assert.deepEqual(geometry.groupGaps, geometry.groupGaps.map(() => 20));
          assert.equal(geometry.listGap, '8px');
          assert.equal(geometry.overflow, false, JSON.stringify({ kind, width, geometry }));
          assert.equal(geometry.actionsFit, true);
        }
      }
    }
    // Search, no-match empty state, keyboard switch, failure rollback, and focus.
    for (const kind of ['subagents', 'skills', 'mcp']) {
      await page.evaluate(kind => window.showFixture(kind), kind);
      await page.locator('.agent-capability-row').first().waitFor();
      const search = page.locator('.agent-capability-search');
      await search.fill('no-matching-demo-9876');
      await page.locator('.agent-capability-empty').waitFor();
      assert.equal(await page.locator('.agent-capability-row').count(), 0);
      await page.locator('.agent-capability-search-clear').click();
      const toggle = page.locator('.agent-capability-row [role="switch"]').first();
      await toggle.waitFor();
      await search.focus();
      for (let i = 0; i < 30 && !(await toggle.evaluate(el => el === document.activeElement)); i++) await page.keyboard.press('Tab');
      assert.equal(await toggle.evaluate(el => el === document.activeElement && el.matches(':focus-visible') && getComputedStyle(el).outlineStyle !== 'none'), true);
      await page.keyboard.press('Space');
      await page.waitForFunction(() => document.querySelector('.agent-capability-row [role="switch"]').getAttribute('aria-checked') === 'false');
      await page.evaluate(() => { window.fixtureRejectToggle = true; });
      await toggle.click();
      await page.waitForFunction(() => document.querySelector('.agent-capability-row [role="switch"]').getAttribute('aria-checked') === 'false' && !document.querySelector('.agent-capability-row [role="switch"]').disabled);
      await page.evaluate(() => { window.fixtureRejectToggle = false; });
    }
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => { window.fixtureLoading = true; window.showFixture('subagents'); });
    await page.locator('.agent-capability-skeleton').waitFor();
    assert.equal(await page.locator('.agent-capability-skeleton-line').first().evaluate(el => getComputedStyle(el).animationName), 'none');
    assert.equal(await page.locator('.agent-capability-panel').evaluate(el => getComputedStyle(el).padding), '16px');
    await page.evaluate(() => { window.fixtureLoading = false; window.fixtureEmpty = true; window.releaseFixture(); });
    await page.locator('.agent-capability-empty').waitFor();
    assert.equal(await page.locator('.agent-capability-row').count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS: 18 real-page/theme/viewport geometry checks; search/empty/keyboard toggle/rollback/focus on all three pages; reduced-motion loading; no page errors. Host API uses demo data.');
  } finally {
    fs.writeFileSync(path.join(scratch, 'settings-spacing-geometry.json'), JSON.stringify(measurements, null, 2));
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
