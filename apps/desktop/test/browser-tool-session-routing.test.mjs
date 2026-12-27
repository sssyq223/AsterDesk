import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import ts from 'typescript';
import { createBrowserMuteControl } from '../electron/main/browser-mute-control.ts';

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
test('Browser discovery preview routes multi-step work to BrowserREPL without replacing single actions', async () => {
  const defs=[];
  const source=readFileSync(new URL('../resources/plugins/pi.browser/main.js',import.meta.url),'utf8');
  const load=new Function('pi',source.replaceAll('export async function','async function')+';return onLoad;');
  await load({agent:{registerTool:def=>defs.push(def)}})();
  const description=defs.find(def=>def.name==='Browser').description;
  assert.match(description.slice(0,180),/ToolSearch/);
  assert.match(description.slice(0,180),/BrowserREPL/);
  assert.match(description,/single-step/);
  assert.match(description,/tab\.mouse/);
});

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
  const wiring = new Function('browserHost', 'createBrowserMuteControl', 'pluginViews', compile(`const result = ${browserObject(parse('electron/main/services/plugin-services.ts'))};`) + ';return result;')(browserHost, createBrowserMuteControl, { isVisibleViewSender: () => false });
  const context = new AsyncLocalStorage();
  const bridge = new Bridge();
  bridge.inFlightTool = () => context.getStore();
  bridge.assertPermission = (_, permission) => assert.equal(permission, 'browser.cdp');
  bridge.services = { browser: wiring };
  const api = bridge.browserApi({ manifest: { id: 'pi.browser' } });
  const actions = [
    ['navigate', { url: 'https://example.com', sessionId: 'forged' }, 'navigate', 1],
    ['listTabs', { sessionId: 'forged' }, 'listTabs', 0],
    ['selectTab', 'opaque-tab-id', 'selectTab', 1],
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
  await assert.rejects(api.listTabs(), /calling session/);
  await assert.rejects(api.selectTab('tab'), /calling session/);
  await assert.rejects(context.run({sessionId:'A'},()=>api.selectTab({tabId:'tab',sessionId:'B'})), {code:'INVALID_ARGUMENT'});
  const before = calls.length;
  api.action('back');
  assert.equal(calls[before].args[1], undefined, 'manual UI chrome retains its visible path outside tool context');
  const deniedBefore = calls.length;
  bridge.assertPermission = () => { throw Object.assign(Error('permission denied'), {code:'PERMISSION_DENIED'}); };
  await assert.rejects(context.run({sessionId:'A'}, () => api.automation({action:'capabilities'})), {code:'PERMISSION_DENIED'});
  await assert.rejects(context.run({sessionId:'A'}, () => api.listTabs()), {code:'PERMISSION_DENIED'});
  await assert.rejects(context.run({sessionId:'A'}, () => api.selectTab('tab')), {code:'PERMISSION_DENIED'});
  assert.equal(calls.length, deniedBefore);
});

test('child process browser API forwards the structured automation request unchanged', async () => {
  const calls=[];
  const api=new Function('call', `return ${browserObject(parse('electron/main/plugin-host-process.mjs'))};`)(
    async (method,args)=>{calls.push({method,args});return {matched:true};});
  const request={action:'wait',selector:'#result',text:'Done',timeoutMs:5000};
  assert.deepEqual(await api.automation(request),{matched:true});
  assert.deepEqual(calls,[{method:'browser.automation',args:[request]}]);
  await api.listTabs({sessionId:'forged'});await api.selectTab('opaque-tab-id');
  assert.deepEqual(calls.slice(1),[{method:'browser.listTabs',args:undefined},{method:'browser.selectTab',args:['opaque-tab-id']}]);
  const source=readFileSync('electron/main/plugin-runtime.ts','utf8');
  const allowlist=source.slice(source.indexOf('const HOST_API_ALLOWLIST'),source.indexOf('const HOST_API_ALLOWLIST')+5500);
  assert.match(allowlist,/"browser.listTabs"/);assert.match(allowlist,/"browser.selectTab"/);
});

test('file root lookup grants only the confirmed session scratch and its bound project folders', async () => {
  const tree = parse('electron/main/services/plugin-services.ts');
  let expression;
  function visit(node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === 'getFileRoots') expression = node.initializer.getText(tree);
    ts.forEachChild(node, visit);
  }
  visit(tree); assert.ok(expression);
  let result = { session: { id: 'A', projectPath: 'A-root' } };
  let failure; const calls = [];
  const host = { call: async (...args) => { calls.push(args); if (failure) throw failure; return result; } };
  const folders = path => path === 'A-root' ? [path, 'A-secondary'] : path === 'unbound' ? ['other-project'] : [path];
  const roots = new Function('getHost', 'getWorkspacePath', 'projectFolderPaths', 'join', 'isSameBrowserPath', 'dataDir',
    compile(`const result = ${expression};`) + ';return result;')(
    () => host, () => 'visible-B-root', folders, join, (left, right) => left === right, 'data');
  const scratch = { path: join('data', 'scratch', 'A'), anchor: 'data' };
  const workspace = path => ({ path, exclude: join('data', 'scratch') });
  assert.deepEqual(await roots('A'), [workspace('A-root'), workspace('A-secondary'), scratch]);
  assert.deepEqual(calls, [['session.get', { id: 'A', summaryOnly: true }]]);
  result = { session: { id: 'A', projectPath: 'unbound' } };
  assert.deepEqual(await roots('A'), [workspace('unbound'), scratch]);
  result = { session: { id: 'A' } }; assert.deepEqual(await roots('A'), [scratch]);
  result = { session: { id: 'B' } }; await assert.rejects(roots('A'), /different owner/);
  result = { session: null }; assert.deepEqual(await roots('missing'), []);
  const count = calls.length;
  for (const nonLocal of ['', '..', '../B', 'A\\B', 'native-pi:remote']) assert.deepEqual(await roots(nonLocal), []);
  assert.equal(calls.length, count);
  failure = new Error('fixture offline'); await assert.rejects(roots('A'), /offline/);
  assert.deepEqual(await roots(undefined), [workspace('visible-B-root')]);
});
