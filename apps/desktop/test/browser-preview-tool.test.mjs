import { readAppSource, readMainSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";

const sidecarSource = await readFile(
  new URL("../../../packages/host-runtime/src/agent-sidecar.ts", import.meta.url),
  "utf8",
);
const mainSource = await readMainSource();
const appSource = await readAppSource();
const apiSource = await readFile(
  new URL("../src/lib/api.ts", import.meta.url),
  "utf8",
);
const protocolSource = await readFile(
  new URL("../../../packages/shared/src/protocol.ts", import.meta.url),
  "utf8",
);
const runtimeSource = await readFile(
  new URL("../../../packages/agent-runtime/src/runtime.ts", import.meta.url),
  "utf8",
);

test("sidecar routes main-local tools before the host-core proxy", () => {
  // Local tools short-circuit tools.execute; other methods still proxy.
  assert.match(sidecarSource, /setLocalTool\(name: string, handler: LocalToolHandler\)/);
  assert.match(
    sidecarSource,
    /method === "tools\.execute"\s*\?\s*this\.localTools\.get/,
  );
  // Host availability is only required on the proxy path, after local
  // dispatch — a local tool must work even if host-core is restarting.
  const proxyBranch = sidecarSource.slice(
    sidecarSource.indexOf('msg.method === "host.proxy"'),
  );
  assert.ok(
    proxyBranch.indexOf("this.localTools.get") <
      proxyBranch.indexOf('throw new Error("host unavailable")'),
  );
});

test("main delegates BrowserPreview authorization to the browser host before notifying the renderer", () => {
  const start = mainSource.indexOf('s.setLocalTool("BrowserPreview"');
  assert.ok(start >= 0);
  const handler = mainSource.slice(start, mainSource.indexOf('s.setLocalTool("AssistantProposeTask"', start));
  assert.match(handler, /async \(\{ args, sessionId \}\)/);
  assert.doesNotMatch(handler, /session\.get|workspace\.get|resolveLocalFile|browserPane\.navigate/);
  const validation = handler.indexOf("await browserHost.previewWorkspaceFile(raw, sessionId)");
  const error = handler.indexOf("if (!preview.ok)");
  const notify = handler.indexOf("sendToRenderer(IPC.event.browserPreview");
  assert.ok(validation >= 0 && error > validation && notify > error);
  assert.match(handler, /sessionId,\s*path: preview\.location/);
  assert.match(protocolSource, /browserPreview: "asterdesk\/browser\/event\/preview"/);
});

test("the registered BrowserPreview handler forwards the resolved session location only on success", async () => {
  const source = await readFile(new URL('../electron/main/runtime/sidecar.ts', import.meta.url), 'utf8');
  const tree = ts.createSourceFile('sidecar.ts', source, ts.ScriptTarget.Latest, true);
  let callback;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 's.setLocalTool' &&
        ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'BrowserPreview') {
      callback = node.arguments[1].getText(tree);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(callback);
  const compiled = ts.transpileModule(`const handler = ${callback};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = [], sent = [];
  const browserHost = { previewWorkspaceFile(path, sessionId) {
    calls.push([path, sessionId]);
    return path === 'demo/index.html'
      ? { ok: true, location: '/session-scratch/demo/index.html' }
      : { ok: false, content: 'Outside session roots' };
  } };
  const handler = new Function('browserHost', 'sendToRenderer', 'IPC', compiled + ';return handler;')(
    browserHost, (...args) => sent.push(args), { event: { browserPreview: 'preview' } });
  const sessionId = 'origin';
  assert.equal((await handler({ args: {}, sessionId })).ok, false);
  assert.deepEqual(await handler({ args: { path: '../other.html' }, sessionId }), {
    ok: false, isError: true, content: 'Outside session roots',
  });
  assert.deepEqual(sent, []);
  const result = await handler({ args: { path: 'demo/index.html', sessionId: 'forged' }, sessionId });
  assert.equal(result.ok, true);
  assert.match(result.content, /Live reload/);
  assert.deepEqual(calls, [['../other.html', sessionId], ['demo/index.html', sessionId]]);
  assert.deepEqual(sent, [['preview', { sessionId, path: '/session-scratch/demo/index.html' }]]);
});

test("renderer routes browser preview events to the originating session", () => {
  assert.match(
    apiSource,
    /onBrowserPreview:[\s\S]*event: \{ sessionId: string; path\?: string; url\?: string \}/,
  );
  const previewHandler =
    appSource.match(/api\.onBrowserPreview\([\s\S]*?\n\s*\}\);/)?.[0] ?? "";
  assert.ok(previewHandler, "browser preview renderer handler exists");
  assert.match(
    previewHandler,
    /openWorkPanelTabForSession\((?:event\.)?sessionId,[\s\S]*browserPluginTab/,
  );
  assert.doesNotMatch(
    appSource,
    /api\.onBrowserPreview\(\(\) => \{\s*useAppStore\.getState\(\)\.openWorkPanelTab/,
  );
  assert.match(appSource, /offBrowserPreview\(\);/);
});

test("agent runtime exposes BrowserPreview in every mode and prompts for it", () => {
  // The complete registry includes BrowserPreview even though the active
  // provider context may defer its schema until ToolSearch activates it.
  const builderStart = runtimeSource.indexOf("const tools =");
  const builderEnd = runtimeSource.indexOf(
    "const builtins = tools.map(exec)",
    builderStart,
  );
  assert.ok(builderStart >= 0 && builderEnd > builderStart);
  assert.match(runtimeSource.slice(builderStart, builderEnd), /"BrowserPreview"/);
  // `path` carries an alias alongside it (D273), so assert the entry and its
  // canonical argument rather than one exact line of source.
  assert.match(
    runtimeSource,
    /BrowserPreview: \{\s*path: pathParam\([^)]*\),\s*file_path: aliasParam\("path"\),\s*\}/,
  );
  // Default system prompt limits preview calls to user-visible HTML work and
  // reuses the live-reloading surface while the page is being refined.
  assert.match(runtimeSource, /user-visible HTML pages/);
  assert.match(runtimeSource, /workspace-relative path, an absolute path in this session's scratch directory/);
  assert.match(runtimeSource, /File to preview in this session's workspace or scratch directory/);
  assert.match(runtimeSource, /first meaningful visual edit/);
  assert.match(runtimeSource, /Reuse that preview while iterating/);
  assert.match(
    runtimeSource,
    /Skip generated, test-only, and non-visual HTML files/,
  );
  assert.match(runtimeSource, /live-reloads/);
});
