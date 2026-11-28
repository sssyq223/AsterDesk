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
  '../safe-open-external': {}, '../chat-ref-resolve': {}, '../session-file-preview': preview,
  '../session-link-recovery': { createSessionLinkRecovery: () => () => {} }, '../fs-index': {},
  '../workspace-roots': { projectFolderPaths: () => [] }, '../browser-host': {},
  '../session-workspace-evidence': {},
  '../git-watch': { GitProjectWatcher: class {} },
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
