import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
const html = readFileSync(new URL('../resources/plugins/pi.browser/views/browser.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
function fixture() {
  const nodes = new Map(), subscriptions = new Map(), startup = deferred(), navigation = deferred(), calls = [];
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
      if (method === 'browser.navigate') return navigation.promise;
      return Promise.resolve(method === 'browser.getHistory' ? [] : null);
    },
  } };
  vm.runInNewContext(script, { window, document, URL, location: { search: '' }, navigator: { language: 'en' },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} }, setTimeout: () => 1, clearTimeout() {} });
  return { element, document, startup, navigation, calls, event: state => subscriptions.get('browser:state')(state) };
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
