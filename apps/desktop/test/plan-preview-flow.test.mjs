import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { register, createRequire } from 'node:module';
import { join } from 'node:path';
import ts from 'typescript';
import * as shared from '@asterdesk/shared';
import * as files from '@asterdesk/host-runtime';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const preview = await import('../electron/main/session-file-preview.ts');
const chatRefs = await import('../electron/main/chat-ref-resolve.ts');
const linkRecovery = await import('../electron/main/session-link-recovery.ts');
const workspaceRoots = await import('../electron/main/workspace-roots.ts');
const require = createRequire(import.meta.url);
function load(path, imports) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const exports = {};
  new Function('require', 'exports', code)(name => {
    assert.ok(Object.hasOwn(imports, name), `unexpected dependency ${name}`);
    return imports[name];
  }, exports);
  return exports;
}
function nodes(tree, predicate) {
  if (tree == null || typeof tree !== 'object') return [];
  if (Array.isArray(tree)) return tree.flatMap(child => nodes(child, predicate));
  return [...(predicate(tree) ? [tree] : []), ...nodes(tree.props?.children, predicate)];
}
const { fileWorkPanelTab, preferredFileWorkPanelTab } = await import('../src/lib/work-panel-tabs.ts');
const { PlanApprovalBar } = load('../src/components/PlanApprovalBar.tsx', {
  react: { useState: value => [value, () => {}], useEffect() {} },
  'react/jsx-runtime': require('react/jsx-runtime'),
  'react-i18next': { useTranslation: () => ({ t: key => key }) },
  '../stores/app-store': { useAppStore: select => select(store) },
  '../lib/work-panel-tabs': { fileWorkPanelTab, preferredFileWorkPanelTab },
  './icons': { IconCheck: 'check', IconChevronDown: 'down', IconFileText: 'file' },
  './ui': { TooltipButton: 'tooltip' },
  './settings/AnchoredMenu': { AnchoredMenu: 'menu' },
});
let store;
const revealed = [];
const { registerWorkspaceIpc } = load('../electron/main/ipc/workspace-ipc.ts', {
  electron: { shell: { showItemInFolder: path => revealed.push(path) } }, 'node:path': require('node:path'), 'node:os': require('node:os'), 'node:fs': require('node:fs'),
  '@asterdesk/shared': shared, '@asterdesk/agent-runtime': {}, '@asterdesk/host-runtime': files,
  '../git-clone': {}, '../git-project': {}, '../composer-paste': {}, '../composer-picker': {},
  '../bootstrap/remote-hosts': { getActiveRemoteHostsBoot: () => null },
  '../safe-open-external': {}, '../chat-ref-resolve': chatRefs, '../session-file-preview': preview,
  '../session-link-recovery': linkRecovery, '../fs-index': {},
  '../workspace-roots': workspaceRoots, '../browser-host': {},
  '../session-workspace-evidence': {},
  '../git-watch': { GitProjectWatcher: class {} },
});

test('chat Show in folder reveals authorized external files and folders without a project', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'chat-reveal-flow-'));
  try {
    const external = join(dir, 'external', '交接 目录');
    const path = join(external, 'HANDOFF.md');
    await mkdir(external, { recursive: true });
    await writeFile(path, '# Handoff');
    const handlers = new Map();
    let permissionMode = 'auto';
    const host = { async call(method) {
      if (method === 'workspace.get') return { workspace: null };
      if (method === 'session.list') return { sessions: [{ id: 's1', permissionMode }] };
      if (method === 'session.getScratchPath') return { path: join(dir, 'scratch', 's1') };
      assert.fail(method);
    } };
    const sender = {};
    registerWorkspaceIpc({
      registrar: {
        handle: (key, handler) => handlers.set(key, handler),
        handleWithEvent: (key, handler) => handlers.set(key, input => handler(sender, input)),
        assertMainWindowSender: event => assert.equal(event, sender),
      },
      getHost: () => host, getSidecar: () => null, dataDir: join(dir, 'profile'),
      currentWorkspacePath: () => null, sendToRenderer() {}, logger: { app() {} },
      stripWinLongPrefix: path => path,
    });
    const toasts = [];
    let completed;
    const state = { workspace: null, activeSessionId: 's1', showToast: message => {
      toasts.push(message);
      completed.resolve();
    } };
    const useAppStore = Object.assign(select => select(state), { getState: () => state });
    const { useRevealChatFileRef } = load('../src/hooks/use-preview-target.ts', {
      react: { useCallback: callback => callback },
      'react-i18next': { useTranslation: () => ({ t: key => key }) },
      '../stores/app-store': { useAppStore },
      '../lib/api': { api: {
        fsResolveRef: (ref, sessionId, interactive, only) =>
          handlers.get(shared.IPC.invoke.fsResolveRef)({ ref, sessionId, interactive, only }),
        fsReveal: async (path, sessionId) => {
          const result = await handlers.get(shared.IPC.invoke.fsReveal)({ path, sessionId });
          completed.resolve();
          return result;
        },
      } },
      '../lib/chat-links': {}, '../lib/open-http-url': {}, '../lib/work-panel-tabs': {},
    });
    const reveal = useRevealChatFileRef();
    // The normal click already previews this external file successfully.
    const content = await handlers.get(shared.IPC.invoke.fsRead)({ path, sessionId: 's1' });
    assert.equal(content.content, '# Handoff');
    for (const target of [path, external]) {
      const before = revealed.length;
      completed = Promise.withResolvers();
      reveal(target);
      await completed.promise;
      assert.deepEqual(toasts, []);
      assert.deepEqual(revealed.slice(before), [target]);
    }
    const before = revealed.length;
    permissionMode = 'ask';
    await assert.rejects(handlers.get(shared.IPC.invoke.fsReveal)({ path, sessionId: 's1' }), /outside allowed roots/);
    await assert.rejects(handlers.get(shared.IPC.invoke.fsReveal)({ path: external, sessionId: 's1' }), /outside allowed roots/);
    permissionMode = 'auto';
    await assert.rejects(handlers.get(shared.IPC.invoke.fsReveal)({ path }), /outside allowed roots/);
    await assert.rejects(handlers.get(shared.IPC.invoke.fsReveal)({ path: join(external, 'missing.md'), sessionId: 's1' }), /outside allowed roots/);
    assert.equal(revealed.length, before, 'denied targets must not reach the native shell');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('Open plan button reads its real checkpoint through IPC without a selected project', async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, 'plan-preview-flow-'));
  try {
    const scratch = join(dir, 'scratch', 's1');
    const project = join(dir, 'project');
    const other = join(dir, 'other-project');
    const relativePath = '.pi/plan/review.md';
    for (const root of [scratch, project, other]) {
      await mkdir(join(root, '.pi/plan'), { recursive: true });
      await writeFile(join(root, relativePath), root === other ? '# Wrong plan' : '# Exact checkpoint\n\nDo not execute.');
    }
    for (const projectPath of [null, project]) {
      const calls = [], handlers = new Map(), opened = [];
      const host = { async call(method, params) {
        calls.push(method);
        if (method === 'session.list') return { sessions: [{ id: 's1', projectPath, permissionMode: 'ask' }] };
        if (method === 'session.getScratchPath') { assert.equal(params.sessionId, 's1'); return { path: scratch }; }
        if (method === 'workspace.get') return { workspace: { path: other } };
        assert.fail(method);
      } };
      registerWorkspaceIpc({
        registrar: { handle: (key, handler) => handlers.set(key, handler), handleWithEvent() {} },
        getHost: () => host, getSidecar: () => null, dataDir: dir, currentWorkspacePath: () => null,
        sendToRenderer() {}, logger: { app() {} }, stripWinLongPrefix: path => path,
      });
      store = { resolvePlan: () => assert.fail('opening must not approve'), showToast() {},
        pluginViews: [{ pluginId: 'pi.file-manager', viewId: 'manager' }],
        openWorkPanelTabForSession: (sessionId, tab) => opened.push({ sessionId, tab }),
      };
      const tree = PlanApprovalBar({ proposal: { id: 'p1', sessionId: 's1', kind: 'plan', status: 'pending', title: 'Review', artifact: { relativePath } }, permissionMode: 'ask' });
      const button = nodes(tree, n => n.props?.['data-testid'] === 'plan-open-artifact')[0];
      button.props.onClick();
      assert.equal(opened.length, 1);
      assert.equal(opened[0].sessionId, 's1');
      assert.equal(opened[0].tab.kind, 'file', 'immutable checkpoint must not require the editable plugin');
      const result = await handlers.get(shared.IPC.invoke.fsRead)({ path: opened[0].tab.resource, sessionId: opened[0].sessionId });
      assert.equal(result.kind, 'text');
      assert.equal(result.content, '# Exact checkpoint\n\nDo not execute.');
      await handlers.get(shared.IPC.invoke.fsReveal)({ path: relativePath, sessionId: 's1' });
      assert.equal(revealed.at(-1), join(projectPath ?? scratch, relativePath));
      await assert.rejects(handlers.get(shared.IPC.invoke.fsReveal)({ path: relativePath, sessionId: 'missing' }), /session not found/);
      assert.ok(!calls.includes('workspace.get'), 'must not resolve against the window project');
      await assert.rejects(handlers.get(shared.IPC.invoke.fsRead)({ path: relativePath, sessionId: 'missing' }), /session not found/);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
