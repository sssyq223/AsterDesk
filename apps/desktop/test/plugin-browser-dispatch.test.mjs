import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const source = readFileSync(new URL('../electron/main/services/plugin-services.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('plugin-services.ts', source, ts.ScriptTarget.Latest, true);
let handler;
function visit(node) {
  if (ts.isPropertyAssignment(node) && node.name.getText(ast) === 'openInBrowser') handler = node.initializer;
  ts.forEachChild(node, visit);
}
visit(ast);
assert.ok(handler, 'the production runtime openInBrowser handler must exist');
// Execute the actual service boundary without starting Electron, plugins or providers.
const handlerJs = ts.transpileModule(`const handler = ${handler.getText(ast)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText;
const createHandler = new Function('getHost', 'browserHost', 'sendToRenderer', 'IPC', `${handlerJs}\nreturn handler;`);

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function fixture() {
  const summary = deferred();
  const preview = deferred();
  const previewEntered = deferred();
  const events = [];
  let previewCalls = 0;
  let calls = 0;
  let current = true;
  const host = { call: async (method, params) => {
    calls++;
    assert.equal(method, 'session.get');
    assert.deepEqual(params, { id: 'session-a', summaryOnly: true });
    return summary.promise;
  } };
  let activeHost = host;
  const open = createHandler(() => activeHost, {
    previewWorkspaceFile: async (path, sessionId) => {
      previewCalls++;
      assert.equal(path, 'D:/workspace/report.html');
      assert.equal(sessionId, 'session-a');
      previewEntered.resolve();
      return preview.promise;
    },
    reveal: async sessionId => { assert.equal(sessionId, 'session-a'); },
  }, (channel, payload) => events.push({ channel, payload }), { event: { browserPreview: 'browserPreview' } });
  return { open, summary, preview, previewEntered, events,
    guard: () => { if (!current) throw Object.assign(new Error('Selection or effective grant changed'), { code: 'CANCELLED' }); },
    stale: () => { current = false; },
    replaceHost: () => { activeHost = { call: host.call }; },
    get previewCalls() { return previewCalls; }, get calls() { return calls; },
  };
}
const localSummary = { session: { id: 'session-a', remote: false } };
const validPreview = { ok: true, location: 'file:///D:/workspace/report.html' };

for (const guardProvided of [true, false]) {
  test(`service opens a validated local preview (guard ${guardProvided ? 'provided' : 'omitted'})`, async () => {
    const f = fixture();
    const pending = f.open('D:/workspace/report.html', 'session-a', guardProvided ? f.guard : undefined);
    f.summary.resolve(localSummary);
    await f.previewEntered.promise;
    assert.deepEqual(f.events, []);
    f.preview.resolve(validPreview);
    await pending;
    assert.equal(f.previewCalls, 1);
    assert.deepEqual(f.events, [{ channel: 'browserPreview', payload: {
      sessionId: 'session-a', path: 'D:/workspace/report.html', url: validPreview.location,
    } }]);
  });
}

test('service rejects a stale invocation before session lookup', async () => {
  const f = fixture();
  f.stale();
  await assert.rejects(f.open('D:/workspace/report.html', 'session-a', f.guard), { code: 'CANCELLED' });
  assert.equal(f.calls, 0);
  assert.deepEqual(f.events, []);
});

for (const stage of ['session', 'preview']) {
  for (const invalidation of ['guard', 'host']) {
    test(`service blocks dispatch when ${invalidation} changes during ${stage}`, async () => {
      const f = fixture();
      const pending = f.open('D:/workspace/report.html', 'session-a', f.guard);
      const rejected = assert.rejects(pending, { code: invalidation === 'guard' ? 'CANCELLED' : 'UNAVAILABLE' });
      if (stage === 'preview') {
        f.summary.resolve(localSummary);
        await f.previewEntered.promise;
      }
      if (invalidation === 'guard') f.stale(); else f.replaceHost();
      if (stage === 'session') f.summary.resolve(localSummary); else f.preview.resolve(validPreview);
      await rejected;
      assert.equal(f.previewCalls, stage === 'session' ? 0 : 1);
      assert.deepEqual(f.events, []);
    });
  }
}

for (const session of [null, { id: 'session-a', remote: true }, { id: 'session-other' }]) {
  test(`service rejects invalid session summary ${JSON.stringify(session)}`, async () => {
    const f = fixture();
    const pending = f.open('D:/workspace/report.html', 'session-a', f.guard);
    f.summary.resolve({ session });
    await assert.rejects(pending, { code: 'UNAVAILABLE' });
    assert.equal(f.previewCalls, 0);
    assert.deepEqual(f.events, []);
  });
}

test('service rejects invalid preview without emitting a renderer request', async () => {
  const f = fixture();
  const pending = f.open('D:/workspace/report.html', 'session-a', f.guard);
  f.summary.resolve(localSummary);
  await f.previewEntered.promise;
  f.preview.resolve({ ok: false, content: 'File unavailable' });
  await assert.rejects(pending, { code: 'UNAVAILABLE', message: 'File unavailable' });
  assert.deepEqual(f.events, []);
});

test('service checks the guard immediately before emitting the preview event', async () => {
  const f = fixture();
  let checks = 0;
  const pending = f.open('D:/workspace/report.html', 'session-a', () => {
    if (++checks === 4) throw Object.assign(new Error('Cancelled'), { code: 'CANCELLED' });
  });
  f.summary.resolve(localSummary);
  await f.previewEntered.promise;
  f.preview.resolve(validPreview);
  await assert.rejects(pending, { code: 'CANCELLED' });
  assert.equal(checks, 4);
  assert.deepEqual(f.events, []);
});
