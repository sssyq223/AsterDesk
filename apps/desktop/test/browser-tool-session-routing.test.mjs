import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import ts from 'typescript';

function parse(path) {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
}
function browserObject(tree) {
  let result;
  function visit(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'browser' && ts.isObjectLiteralExpression(node.initializer)) result = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(result, 'production browser implementation must exist');
  return result.getText(tree);
}
function compile(source) {
  return ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
}

// Execute the actual host API handlers and actual service wiring, rather than a
// duplicated forwarding implementation or a regex assertion on source text.
test('every browser handler forwards trusted async tool context through production service wiring', async () => {
  const runtime = parse('electron/main/plugin-runtime.ts');
  const cls = runtime.statements.find(n => ts.isClassDeclaration(n) && n.name?.text === 'PluginRuntime');
  const contextMethod = cls.members.find(n => n.name?.getText(runtime) === 'browserSessionId');
  const Bridge = new Function('apiError', compile(`class Bridge {
    ${contextMethod.getText(runtime)}
    browserApi(loaded) { const pluginId = loaded.manifest.id; return ${browserObject(runtime)}; }
  }`) + ';return Bridge;')((code, message) => Object.assign(new Error(message), { code }));
  const calls = [];
  const browserHost = new Proxy({}, { get: (_, method) => (...args) => { calls.push({ method, args }); return Promise.resolve({}); } });
  const wiring = new Function('browserHost', compile(`const result = ${browserObject(parse('electron/main/services/plugin-services.ts'))};`) + ';return result;')(browserHost);
  const context = new AsyncLocalStorage();
  const bridge = new Bridge();
  bridge.inFlightTool = () => context.getStore();
  bridge.assertPermission = (_, permission) => assert.equal(permission, 'browser.cdp');
  bridge.services = { browser: wiring };
  const api = bridge.browserApi({ manifest: { id: 'pi.browser' } });
  const actions = [
    ['navigate', { url: 'https://example.com', sessionId: 'forged' }, 'navigate', 1],
    ['snapshot', { sessionId: 'forged' }, 'snapshot', 0],
    ['screenshot', { fullPage: true, sessionId: 'forged' }, 'screenshot', 1],
    ['click', { uid: 'e1', sessionId: 'forged' }, 'click', 1],
    ['fill', { uid: 'e1', text: 'text', sessionId: 'forged' }, 'fill', 2],
    ['evaluate', { expression: 'location.href', sessionId: 'forged' }, 'evaluate', 1],
    ['console', { limit: 3, sessionId: 'forged' }, 'console', 1],
    ['cdp', { method: 'Input.dispatchKeyEvent', params: {}, sessionId: 'forged' }, 'cdpCommand', 2],
    ['automation', { action: 'viewport', width: 390, height: 844, sessionId: 'forged' }, 'automation', 1],
    ['action', 'reload', 'action', 1],
    ['getState', undefined, 'getState', 0],
    ['openExternal', undefined, 'openExternal', 0],
  ];
  await Promise.all(['A', 'B'].map(sessionId => context.run({ sessionId }, async () => {
    for (const [method, input, target, index] of actions) {
      await Promise.resolve(); // Interleave both invocation contexts.
      const before = calls.length;
      const result = api[method](input);
      const call = calls[before];
      assert.equal(call.method, target);
      assert.equal(call.args[index], sessionId, `${method} must not use visible/forged/other invocation session`);
      await result;
    }
  })));
  await assert.rejects(context.run({ sessionId: ' ' }, () => api.snapshot()), /calling session/);
  const before = calls.length;
  api.action('back');
  assert.equal(calls[before].args[1], undefined, 'manual UI chrome retains its visible path outside tool context');
  const deniedBefore = calls.length;
  bridge.assertPermission = () => { throw Object.assign(Error('permission denied'), {code:'PERMISSION_DENIED'}); };
  await assert.rejects(context.run({sessionId:'A'}, () => api.automation({action:'capabilities'})), {code:'PERMISSION_DENIED'});
  assert.equal(calls.length, deniedBefore);
});

test('child process browser API forwards the structured automation request unchanged', async () => {
  const calls=[];
  const api=new Function('call', `return ${browserObject(parse('electron/main/plugin-host-process.mjs'))};`)(
    async (method,args)=>{calls.push({method,args});return {matched:true};});
  const request={action:'wait',selector:'#result',text:'Done',timeoutMs:5000};
  assert.deepEqual(await api.automation(request),{matched:true});
  assert.deepEqual(calls,[{method:'browser.automation',args:[request]}]);
});

test('calling session root lookup fails closed instead of inheriting the visible project', async () => {
  const tree = parse('electron/main/services/plugin-services.ts');
  let expression;
  function visit(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'getFileRoot') expression = node.initializer.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(expression);
  let result = { session: { projectPath: 'A-root' } };
  let failure; const calls = [];
  const host = { call: async (...args) => { calls.push(args); if (failure) throw failure; return result; } };
  const root = new Function('getHost', 'getWorkspacePath', compile(`const result = ${expression};`) + ';return result;')(
    () => host, () => 'visible-B-root');
  assert.equal(await root('A'), 'A-root'); assert.equal(calls[0][1].id, 'A');
  result = { session: {} }; assert.equal(await root('A'), null);
  result = { session: null }; await assert.rejects(root('missing'), /not available/);
  failure = new Error('fixture offline'); await assert.rejects(root('A'), /offline/);
  assert.equal(await root(undefined), 'visible-B-root', 'only the explicit manual UI path may use the visible workspace');
});
