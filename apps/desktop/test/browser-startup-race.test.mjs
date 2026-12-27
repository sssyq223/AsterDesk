import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
const html = readFileSync(new URL('../resources/plugins/pi.browser/views/browser.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function deferred() { let resolve, reject; const promise = new Promise((r, j) => { resolve = r; reject = j; }); return { promise, resolve, reject }; }
function fixture() {
  const nodes = new Map(), subscriptions = new Map(), startup = deferred(), navigation = deferred(), navigations = [], calls = [];
  function element(id) {
    if (nodes.has(id)) return nodes.get(id);
    const listeners = new Map();
    const el = { id, value: '', textContent: '', style: {}, dataset: {}, children: [], hidden: false,
      classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, replaceChildren(...x) { this.children = x; },
      append(...x) { this.children.push(...x); }, appendChild(x) { this.children.push(x); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      emit(type) { listeners.get(type)?.({ preventDefault() {} }); },
      focus() { document.activeElement = this; this.emit("focus"); }, select() {},
      getBoundingClientRect() { return { x: 0, y: 0, width: 500, height: 500 }; },
    }; nodes.set(id, el); return el;
  }
  const document = { body: null, hasFocus: () => true, activeElement: null, getElementById: element, createElement: tag => element(Symbol(tag)),
    createTextNode: text => ({ textContent: text }), documentElement: { dataset: {} } };
  const window = { matchMedia: () => ({ matches: false }), addEventListener() {}, pluginBridge: {
    on(event, fn) { subscriptions.set(event, fn); },
    invoke(method, arg) { calls.push({ method, arg });
      if (method === 'browser.getState') return startup.promise;
      if (method === 'browser.navigate') {
        const request = navigations.length ? deferred() : navigation;
        navigations.push(request);
        return request.promise;
      }
      return Promise.resolve(method === 'browser.getHistory' ? [] : null);
    },
  } };
  vm.runInNewContext(script, { window, document, URL, location: { search: '' }, navigator: { language: 'en' },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} }, setTimeout: () => 1, clearTimeout() {} });
  return { element, document, startup, navigation, navigations, calls, event: state => subscriptions.get('browser:state')(state) };
}

test('late startup state does not overwrite a submitted navigation or steal focus', async () => {
  const h = fixture(), input = h.element('url');
  input.value = 'https://new.example'; h.element('form').emit('submit');
  h.document.activeElement = h.element('guest');
  h.startup.resolve({ url: 'about:blank' }); await flush();
  assert.equal(input.value, 'https://new.example');
  assert.equal(h.document.activeElement, h.element('guest'));
  h.navigation.resolve({ url: 'https://new.example', loading: false }); await flush();
  assert.equal(input.value, 'https://new.example'); assert.equal(h.element('empty').hidden, true);
});

test('new browser state event owns the UI over an older startup snapshot', async () => {
  const h = fixture(); h.event({ url: 'https://event.example' });
  h.startup.resolve({ url: 'about:blank' }); await flush();
  assert.equal(h.element('url').value, 'https://event.example'); assert.equal(h.element('empty').hidden, true);
});

test('typing before startup completes keeps the draft and receives early focus', async () => {
  const h = fixture(), input = h.element('url');
  assert.equal(h.document.activeElement, input);
  input.value = 'my unfinished address'; input.emit('input');
  h.startup.resolve({ url: 'about:blank' }); await flush();
  assert.equal(input.value, 'my unfinished address');
});

test('untouched startup restores an existing page without blocking controls', async () => {
  const h = fixture(); h.startup.resolve({ url: 'https://restored.example' }); await flush();
  assert.equal(h.element('empty').hidden, true);
  h.element('url').value = 'https://next.example'; h.element('form').emit('submit');
  assert.equal(h.calls.filter(x => x.method === 'browser.navigate').length, 1);
});


test('opening browser chrome only reads page state, without handoff, navigation or reload', async () => {
  assert.doesNotMatch(html, /agent-access|agent-status|AgentAccess|agentShared/);
  const h = fixture();
  h.startup.resolve({ sessionId: 'A', tabId: 'a', url: 'https://retained.example', audioMuted: false });
  await flush();
  h.event({ sessionId: 'A', tabId: 'a', url: 'https://retained.example', title: 'Changed', audioMuted: false });
  await flush();
  assert.equal(h.element('url').value, 'https://retained.example');
  assert.ok(h.calls.some(row => row.method === 'browser.getState'));
  assert.ok(h.calls.every(row => !/AgentAccess/.test(row.method) && !['browser.navigate', 'browser.action'].includes(row.method)));
});


for (const [change, target] of [
  ['session', { sessionId: 'B', tabId: 'a' }],
  ['tab', { sessionId: 'A', tabId: 'b' }],
]) for (const outcome of ['success', 'failure']) {
  test(`late navigation ${outcome} after a ${change} switch cannot repaint or change guest visibility`, async () => {
    const h = fixture(), input = h.element('url');
    const original = { sessionId: 'A', tabId: 'a', url: 'https://a.example/', audioMuted: false };
    h.startup.resolve(original); await flush();
    input.value = 'https://requested.example/'; h.element('form').emit('submit');
    h.event({ ...target, url: 'about:blank', audioMuted: true }); await flush();
    input.value = 'unfinished address in the new target'; input.emit('input');
    const count = h.calls.length;
    const status = h.element('history-status').textContent;
    if (outcome === 'success') h.navigation.resolve({ ...original, url: 'https://late.example/' });
    else h.navigation.reject(new Error('Old target navigation failed'));
    await flush();
    assert.equal(h.calls.length, count, 'stale completions must not report bounds or visibility');
    assert.equal(input.value, 'unfinished address in the new target');
    assert.equal(h.element('empty').hidden, false);
    assert.equal(h.element('reload').disabled, true);
    assert.equal(h.element('mute').title, 'Unmute tab');
    assert.equal(h.element('history-status').textContent, status);
  });
}

for (const outcome of ['success', 'failure']) {
  test(`switching away and back invalidates the old navigation ${outcome}`, async () => {
    const h = fixture(), input = h.element('url');
    const original = { sessionId: 'A', tabId: 'a', url: 'https://a.example/' };
    h.startup.resolve(original); await flush();
    input.value = 'https://requested.example/'; h.element('form').emit('submit');
    h.event({ sessionId: 'B', tabId: 'b', url: 'https://b.example/' });
    h.event({ ...original, url: 'https://a-current.example/' }); await flush();
    const count = h.calls.length;
    if (outcome === 'success') h.navigation.resolve({ ...original, url: 'https://late.example/' });
    else h.navigation.reject(new Error('Old navigation failed'));
    await flush();
    assert.equal(h.calls.length, count);
    assert.equal(input.value, 'https://a-current.example/');
  });
}

test('a new target can submit the same URL before the old request settles', async () => {
  const h = fixture(), input = h.element('url');
  const a = { sessionId: 'A', tabId: 'a', url: 'https://a.example/' };
  const b = { sessionId: 'B', tabId: 'b', url: 'https://b.example/' };
  h.startup.resolve(a); await flush();
  input.value = 'https://requested.example/'; h.element('form').emit('submit');
  h.event(b);
  input.value = 'https://requested.example/'; h.element('form').emit('submit');
  assert.equal(h.navigations.length, 2, 'duplicate suppression belongs to the current target');
  h.event({ ...b, isLoading: true });
  const count = h.calls.length;
  h.navigations[0].resolve({ ...a, url: 'https://late.example/' }); await flush();
  assert.equal(h.calls.length, count);
  h.navigations[1].resolve({ ...b, url: 'https://redirected.example/' }); await flush();
  assert.equal(input.value, 'https://redirected.example/');
  assert.equal(h.element('reload').disabled, false);
});

for (const outcome of ['success', 'failure']) {
  test(`same-target state broadcasts preserve a valid navigation ${outcome} and newer input`, async () => {
    const h = fixture(), input = h.element('url');
    const owner = { sessionId: 'A', tabId: 'a', url: 'https://a.example/' };
    h.startup.resolve(owner); await flush();
    input.value = 'https://requested.example/'; h.element('form').emit('submit');
    h.event({ ...owner, isLoading: true });
    input.value = 'new draft during navigation'; input.emit('input');
    const count = h.calls.length;
    if (outcome === 'success') h.navigation.resolve({ ...owner, url: 'https://redirected.example/' });
    else h.navigation.reject(new Error('Current navigation failed'));
    await flush();
    assert.ok(h.calls.length > count, 'the current completion must still paint');
    assert.equal(input.value, 'new draft during navigation');
    assert.equal(h.element('reload').disabled, false);
    if (outcome === 'failure') assert.equal(h.element('history-status').textContent, 'Could not open this page. Please try again.');
    else {
      input.emit('blur');
      h.event({ ...owner, url: 'https://redirected.example/' });
      assert.equal(input.value, 'https://redirected.example/');
    }
  });
}
