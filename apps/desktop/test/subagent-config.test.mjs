import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
const source = readFileSync(new URL('../src/components/settings/AgentSubagentsPage.tsx', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
const builtin = { name: 'explorer', description: 'Find code', prompt: 'Original prompt', tools: ['Read'], enabled: true };
const baseDraft = { id: '', name: '', description: '', body: '', tools: [], inheritTools: false, model: '', fallbackModels: [], thinkingLevel: '', behaviorMode: 'inherit', maxTokens: 0, enabled: true, scope: { level: 'global' } };
const settle = () => new Promise(resolve => setImmediate(resolve));
function harness({ owned = [], enabled = true } = {}) {
  let data = { owned, builtins: [{ ...builtin, enabled }] }, cursor = 0;
  const hooks = [], writes = [], reads = [], toasts = [];
  let save = async () => {}, read = async id => ({ subagent: owned.find(row => row.id === id), body: 'Saved prompt' });
  const react = { useMemo: f => f(), useState(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = initial; return [hooks[i], next => hooks[i] = typeof next === 'function' ? next(hooks[i]) : next]; }, useRef(initial) { const i = cursor++; if (!(i in hooks)) hooks[i] = { current: initial }; return hooks[i]; } };
  const components = new Proxy({}, { get: (_, name) => name });
  const modules = {
    react, 'react/jsx-runtime': { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) },
    'react-i18next': { useTranslation: () => ({ t: key => key }) },
    '../../stores/app-store': { useAppStore: select => select({ showToast: (...args) => toasts.push(args) }) },
    '../../hooks/use-host-collection': { useHostCollection: () => ({ data, setData: fn => data = fn(data), reload: async () => {} }) },
    './AgentCapabilityLayout': new Proxy({}, { get: (_, key) => key === 'useArmedDelete' ? () => ({ armed: null, setArmed() {} }) : key === 'matchesCapabilitySearch' ? () => true : key }),
    './SubagentEditorSheet': { SubagentEditorSheet: 'SubagentEditorSheet', emptySubagentDraft: () => ({ ...baseDraft }), draftFromDefinition: d => ({ ...baseDraft, name: 'Display name', description: d.description, body: d.prompt, tools: d.tools }), draftFromRecord: (r, body) => ({ ...baseDraft, ...r, body }), mergeSubagentToolGrant: (inherit, tools) => inherit ? ['inherit', ...tools] : tools, subagentPresetCopyKey: id => id === 'explorer' ? 'presetExplorerName' : null },
    './subagent-settings': {}, '../icons': components,
    '../../lib/api': { api: { readUserSubagent: async id => { reads.push(id); return read(id); }, createUserSubagent: async payload => { writes.push({ kind: 'create', payload }); await save(); }, updateUserSubagent: async (id, payload) => { writes.push({ kind: 'update', id, payload }); await save(); } } },
  };
  const exports = {};
  vm.runInNewContext(compiled, { exports, Error, require: name => { assert.ok(name in modules, name); return modules[name]; } });
  function nodes(type) { cursor = 0; const tree = exports.AgentSubagentsPage({ settings: { allowSubagents: false }, saveSettings: async () => {} }); const found = []; function visit(n) { if (!n || typeof n !== 'object') return; if (n.type === type) found.push(n.props); for (const v of Object.values(n)) if (Array.isArray(v)) v.forEach(visit); else visit(v); } visit(tree); return found; }
  return { writes, reads, toasts, nodes, row: () => nodes('CapabilityCard')[0], editor: () => nodes('SubagentEditorSheet')[0], setSave: fn => save = fn, setRead: fn => read = fn };
}
test('builtin row has a persistent edit button and opens a same-handle configuration', () => {
  const h = harness(); const row = h.row();
  // The card puts its primary action in the corner cluster beside the switch.
  assert.equal(row.corner.type, 'CapabilityButton');
  row.corner.props.onClick();
  const e = h.editor();
  assert.equal(e.builtinHandle, 'explorer'); assert.equal(e.draft.name, 'explorer');
  assert.equal(e.draft.body, 'Original prompt'); assert.equal(e.editing, null);
  e.onClose(); assert.equal(h.editor(), undefined); assert.equal(h.writes.length, 0);
});
test('disabled builtin configuration preserves disabled state and does not enable the master switch', () => {
  const h = harness({ enabled: false }); h.row().onOpen();
  assert.equal(h.editor().draft.enabled, false);
  assert.equal(h.nodes('CapabilityToggle').find(n => n.label === 'settings.allowSubagents').checked, false);
});
test('save preserves the handle, prompt, model and permission fields and suppresses duplicate clicks', async () => {
  const h = harness(); h.row().onOpen(); const e = h.editor();
  e.setDraft({ ...e.draft, name: 'not-the-handle', body: 'Custom prompt', model: 'provider/model', thinkingLevel: 'high', inheritTools: true, tools: ['Read'], fallbackModels: ['other/model'], maxTokens: 1000 });
  let release; h.setSave(() => new Promise(resolve => release = resolve)); const edited = h.editor();
  edited.onSave(); edited.onSave(); assert.equal(h.writes.length, 1); assert.equal(h.editor().saving, true);
  const p = h.writes[0].payload;
  assert.equal(Object.hasOwn(p, 'behaviorMode'), false);
  assert.equal(p.name, 'explorer'); assert.equal(p.body, 'Custom prompt'); assert.equal(p.model, 'provider/model'); assert.equal(p.thinkingLevel, 'high'); assert.deepEqual([...p.tools], ['inherit', 'Read']); assert.equal(p.maxTokens, 1000);
  release(); await settle(); assert.equal(h.editor(), undefined);
});
test('existing same-handle document is read and updated, never duplicated', async () => {
  const h = harness({ owned: [{ ...baseDraft, id: 'explorer', name: 'explorer', enabled: false }] });
  h.row().onOpen(); h.row().onOpen(); await settle();
  assert.deepEqual(h.reads, ['explorer']); assert.equal(h.editor().draft.body, 'Saved prompt'); assert.equal(h.editor().draft.enabled, false);
  h.editor().onSave(); await settle(); assert.equal(h.writes[0].kind, 'update'); assert.equal(h.writes[0].id, 'explorer');
});
test('failed save keeps the edited prompt open and permits retry', async () => {
  const h = harness(); h.row().onOpen(); h.setSave(async () => { throw Error('disk full'); });
  h.editor().onSave(); await settle(); assert.equal(h.editor().draft.body, 'Original prompt'); assert.equal(h.editor().saving, false); assert.equal(h.toasts.at(-1)[0], 'disk full');
  h.setSave(async () => {}); h.editor().onSave(); await settle(); assert.equal(h.writes.length, 2); assert.equal(h.editor(), undefined);
});
test('failed document read does not open a blank replacement editor', async () => {
  const h = harness({ owned: [{ ...baseDraft, id: 'explorer', name: 'explorer' }] }); h.setRead(async () => { throw Error('read failed'); });
  h.row().onOpen(); await settle(); assert.equal(h.editor(), undefined); assert.equal(h.writes.length, 0); assert.equal(h.toasts.at(-1)[0], 'read failed');
});
test('all locales explain same-handle persistence and builtin restoration', () => {
  for (const locale of ['en', 'zh-CN', 'zh-TW', 'de', 'es', 'fr', 'ko', 'tr']) assert.match(readFileSync(new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url), 'utf8'), /builtinCustomizeHint:/);
});
