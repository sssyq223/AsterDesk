import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { BrowserHistory, historyUrl, historyFavicon } = await import('../electron/main/browser-history.ts');

test('history excludes internal pages and credentials but keeps exact usable routes', () => {
  for (const value of ['file:///a.html', 'about:blank', 'javascript:alert(1)', 'https://user:pass@test.com/', 'https://test.com/?access_token=x', 'https://test.com/#token=x']) assert.equal(historyUrl(value), null);
  assert.equal(historyUrl('https://example.com/#/dashboard'), 'https://example.com/#/dashboard');
});

test('history deduplicates, ranks, serializes concurrent writes and survives reopening', async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'browser-history-'));
  try {
    const file = join(dir, 'history.json');
    const store = new BrowserHistory(file);
    await Promise.all([store.record('https://a.test/', 'A', 1000), store.record('https://b.test/', 'B', 2000)]);
    await store.record('https://a.test/', 'A new', 3000);
    assert.equal((await store.list()).find(x => x.url === 'https://a.test/').visits, 1);
    await store.record('https://a.test/', 'A frequent', 40000);
    await store.record('https://b.test/', 'B recent', 41000);
    await store.record('https://a.test/', 'A frequent', 80000);
    const restored = new BrowserHistory(file);
    assert.equal((await restored.list())[0].title, 'A frequent');
    assert.equal((await restored.list()).length, 2);
    await restored.remove('https://a.test/');
    assert.equal((await new BrowserHistory(file).list()).length, 1);
    await restored.clear();
    assert.deepEqual(await new BrowserHistory(file).list(), []);
    await writeFile(file, '{invalid');
    assert.deepEqual(await new BrowserHistory(file).list(), []);
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test('history bounds persistence to 100 entries and recommendations to 8', async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'browser-history-'));
  try {
    const file = join(dir, 'history.json');
    const store = new BrowserHistory(file);
    await Promise.all(Array.from({length:105}, (_, i) => store.record(`https://site${i}.test/`, 'Site', i)));
    assert.equal((await store.list()).length, 8);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).length, 100);
    assert.equal((await store.list())[0].url, 'https://site104.test/');
  } finally { await rm(dir, {recursive:true, force:true}); }
});


test('favicon metadata survives reopen and does not change ranking or resurrect removed history', async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'browser-icons-'));
  try {
    const file = join(dir, 'history.json'); const store = new BrowserHistory(file);
    await store.record('https://a.test/path', 'A', 1000, 'https://a.test/assets/icon.png');
    await store.record('https://a.test/path', 'A', 2000);
    assert.equal((await store.list())[0].favicon, 'https://a.test/assets/icon.png');
    await store.updateFavicon('https://a.test/path', 'https://cdn.test/a.png');
    const saved = (await new BrowserHistory(file).list())[0];
    assert.equal(saved.favicon, 'https://cdn.test/a.png'); assert.equal(saved.visits, 1); assert.equal(saved.lastVisited, 2000);
    await store.updateFavicon('https://a.test/path', 'file:///secret.png');
    assert.equal((await store.list())[0].favicon, saved.favicon);
    await store.remove('https://a.test/path'); await store.updateFavicon('https://a.test/path', saved.favicon);
    assert.deepEqual(await store.list(), []);
    await store.record('https://b.test/', 'B', 3000);
    await store.clear(); await store.updateFavicon('https://b.test/', 'https://b.test/favicon.ico');
    assert.deepEqual(await new BrowserHistory(file).list(), []);
    await writeFile(file, JSON.stringify([{ url: 'https://old.test/', title: 'Old', visits: 1, lastVisited: 1 }]));
    assert.equal((await new BrowserHistory(file).list())[0].favicon, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('favicon metadata rejects credentials, local URLs and oversized inline images', () => {
  for (const value of ['file:///a.png', 'javascript:alert(1)', 'https://u:p@test.com/a.png', 'https://test.com/i?token=secret', 'data:text/html;base64,AAAA', 'data:image/png;base64,' + 'A'.repeat(65536)]) assert.equal(historyFavicon(value), undefined);
  assert.equal(historyFavicon('data:image/png;base64,AAAA'), 'data:image/png;base64,AAAA');
  assert.equal(historyFavicon('https://site.test/favicon.svg'), 'https://site.test/favicon.svg');
});

const page = await readFile(new URL('../resources/plugins/pi.browser/views/browser.html', import.meta.url), 'utf8');
const iconSource = page.slice(page.indexOf('const createHistoryIcon ='), page.indexOf('const renderHistory ='));
function iconFixture(entry = {}) {
  const elements = [];
  const document = { createElement(tag) { const node = { tag, handlers: {}, children: [], textContent: '', loads: [],
    addEventListener(event, callback) { this.handlers[event] = callback; },
    replaceChildren(...children) { this.children = children; this.textContent = ''; },
    set src(value) { this.loads.push(value); }, get src() { return this.loads.at(-1); },
  }; elements.push(node); return node; } };
  const make = new Function('document', 'URL', iconSource + ';return createHistoryIcon;')(document, URL);
  const icon = make(entry, new URL('https://site.test/page?query=1'), 'Example');
  return { icon, image: elements.find(node => node.tag === 'img') };
}
test('history card displays the saved favicon after load without leaking referrer', () => {
  const {icon, image} = iconFixture({favicon:'https://cdn.test/icon.png'});
  assert.equal(icon.textContent, 'E'); assert.equal(image.src, 'https://cdn.test/icon.png');
  assert.equal(image.referrerPolicy, 'no-referrer'); image.handlers.load();
  assert.deepEqual(icon.children, [image]); assert.equal(icon.textContent, '');
});
test('legacy cards load their own origin favicon without a third-party lookup', () => {
  const {image} = iconFixture(); assert.equal(image.src, 'https://site.test/favicon.ico');
});
test('broken icons try the site fallback once and retain the letter if both fail', () => {
  const {icon, image} = iconFixture({favicon:'https://cdn.test/broken.png'});
  image.handlers.error(); assert.equal(image.src, 'https://site.test/favicon.ico');
  image.handlers.error(); assert.equal(image.loads.length, 2); assert.equal(icon.textContent, 'E');
});
test('unsafe card icon metadata cannot load local files or credentialed URLs', () => {
  for (const favicon of ['file:///private.png', 'javascript:alert(1)', 'https://u:p@site.test/i']) {
    assert.equal(iconFixture({favicon}).image.src, 'https://site.test/favicon.ico');
  }
});
