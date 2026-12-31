import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const styles = join(repo, 'apps/desktop/src/styles');
const browser = process.env.ASTERDESK_TEST_BROWSER ?? [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find(existsSync);
const baseline = process.env.ASTERDESK_THEME_TEST_BASELINE === '1';
const changed = new Set(['tokens.css', 'theme-overrides.css', 'chat-readability.css'].map(name => join(styles, name)));
function sheet(path) {
  const source = baseline && changed.has(path)
    ? execFileSync('git', ['show', `HEAD:${path.slice(repo.length + 1).replaceAll('\\', '/')}`], { cwd: repo, encoding: 'utf8' })
    : readFileSync(path, 'utf8');
  return source.replace(/@import\s+["']([^"']+)["'];/g, (_, name) => {
    if (name === 'tailwindcss') return '';
    const next = name.startsWith('@asterdesk/chat-ui/')
      ? join(repo, 'packages/chat-ui/src', name.slice('@asterdesk/chat-ui/'.length))
      : resolve(dirname(path), name);
    return sheet(next);
  });
}

test('night reading ink preserves navigation states, light theme and semantic colors', {
  skip: !browser && 'Set ASTERDESK_TEST_BROWSER to an installed Chromium browser',
  timeout: 60000,
}, () => {
  assert.ok(existsSync(browser), 'a Chromium fixture browser must be available');
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'dark-reading-ink-'));
  try {
    const html = join(dir, 'fixture.html');
    writeFileSync(html, `<!doctype html><html data-theme="dark"><meta charset="utf-8">
<style>${sheet(join(styles, 'globals.css'))}</style>
<div class="app-shell">
  <aside class="sidebar">
    <button id="nav" class="sidebar-primary-action">New chat</button>
    <div id="row" class="thread-item"><button class="thread-item-main"><span id="title" class="thread-item-title"><span class="thread-item-title-label">Conversation</span><span class="thread-item-title-marquee">Conversation</span></span></button></div>
  </aside>
  <main class="thread-content"><div id="prose" class="prose-chat"><p>Body copy</p></div><div id="thinking" class="prose-chat thinking-prose">Thinking</div></main>
</div>
<div class="context-menu is-open"><button id="menu" class="context-menu-item">Rename</button><button id="danger" class="context-menu-item danger">Delete</button><button id="disabled" class="context-menu-item" disabled>Unavailable</button></div>
<div id="primary" style="color:var(--ds-text-primary)"></div><div id="error" style="color:var(--ds-error)"></div><div id="muted" style="color:var(--ds-text-muted)"></div>
<pre id="result"></pre>
<script>
const checks=[];
const color=id=>getComputedStyle(document.getElementById(id)).color;
const check=(ok,label)=>{if(!ok)throw Error(label);checks.push(label)};
try {
 check(color('prose')==='rgb(208, 208, 208)','night body uses soft reading ink');
 check(color('title')==='rgb(200, 200, 200)','ordinary conversation titles are soft grey');
 check(color('nav')==='rgb(200, 200, 200)','sidebar menu labels are soft grey');
 check(color('menu')==='rgb(200, 200, 200)','portalled menu labels are soft grey');
 check(color('primary')==='rgb(255, 255, 255)','global heading and action ink is unchanged');
 check(color('danger')===color('error'),'destructive menu item keeps error ink');
 check(color('disabled')===color('muted'),'disabled menu item keeps muted ink');
 const thinking=color('thinking');
 check(thinking!==color('prose'),'thinking remains separate from body ink');
 const row=document.getElementById('row');
 const idle=getComputedStyle(row).backgroundColor;
 row.classList.add('active');
 check(color('title')==='rgb(224, 224, 224)','selected title retains brighter emphasis');
 check(getComputedStyle(row).backgroundColor!==idle,'selection fill remains visible');
 row.classList.remove('active');
 row.querySelector('button').focus();
 check(color('title')==='rgb(224, 224, 224)','keyboard-focused title has emphasis');
 row.querySelector('button').blur();
 check(color('title')==='rgb(200, 200, 200)','leaving the row restores ordinary ink');
 check(color('thinking')===thinking,'navigation changes do not change status ink');
 document.documentElement.dataset.theme='light';
 for(const id of ['prose','title','nav','menu'])check(color(id)===color('primary'),'light '+id+' keeps original primary ink');
 check(color('danger')===color('error'),'light destructive item keeps error ink');
 check(color('disabled')===color('muted'),'light disabled item keeps muted ink');
 document.documentElement.dataset.theme='dark';
 check(color('title')==='rgb(200, 200, 200)','switching back restores soft night ink');
 document.getElementById('result').textContent=JSON.stringify({ok:true,checks});
} catch(error){document.getElementById('result').textContent=JSON.stringify({ok:false,error:String(error),checks})}
</script></html>`);
    const result = spawnSync(browser, [
      '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
      `--user-data-dir=${join(dir, 'profile')}`, '--dump-dom', pathToFileURL(html).href,
    ], { encoding: 'utf8', timeout: 50000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.slice(-1500));
    const encoded = result.stdout.match(/<pre id="result">([^<]+)<\/pre>/)?.[1];
    assert.ok(encoded, 'fixture reports computed-style checks');
    const report = JSON.parse(encoded.replaceAll('&amp;', '&').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"'));
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.ok(report.checks.length >= 20, 'all theme and navigation checks ran');
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});
