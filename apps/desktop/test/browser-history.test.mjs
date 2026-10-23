import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { BrowserHistory, historyUrl } = await import('../electron/main/browser-history.ts');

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
