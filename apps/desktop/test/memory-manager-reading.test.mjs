import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
const catalogModule = {};
new Function('exports', ts.transpileModule(readFileSync(new URL('../../../packages/i18n/src/locales/en/index.ts', import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText)(catalogModule);
const translate = (key, args) => {
  const value = key.split('.').reduce((acc, part) => acc?.[part], catalogModule.en) ?? key;
  return typeof value === 'string' && args ? value.replace(/\{\{(\w+)\}\}/g, (_, k) => String(args[k] ?? '')) : value;
};

const fixture = (id = 'one', overrides = {}) => ({
  id, scope: 'project', scopeKey: 'D:/sample', title: `Rule ${id}`,
  content: '## Rule\n\nKeep the existing contract.', kind: 'constraint', source: 'user',
  status: 'active',
  pinned: false, createdAt: 1, updatedAt: 2, accessedAt: 2, revision: 1, ...overrides,
});
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const empty = () => ({ memories: [], candidates: [], origins: [], sources: [], partitions: [], total: 0, candidateTotal: 0 });

// Render the real manager and run its effects. Only host/store, dialog, input,
// and Markdown boundaries are replaced; selection and mutation wiring is real.
function harness({ records = [fixture()], candidates = [], entries = [], intercept, sessions = [], documents = [], profileOnly = false, ...initialProps } = {}) {
  const slots = [], effects = [], calls = [];
  let cursor = 0, tree, closed = 0, unmounted = false, lateUpdates = 0;
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [slots[index], value => { if (unmounted) lateUpdates++; slots[index] = typeof value === 'function' ? value(slots[index]) : value; }];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useEffect(effect, deps) {
      const index = cursor++, previous = slots[index];
      if (!previous || !deps || deps.some((value, i) => !Object.is(value, previous.deps?.[i]))) {
        const next = { deps, cleanup: previous?.cleanup };
        slots[index] = next;
        effects.push(() => { next.cleanup?.(); next.cleanup = effect(); });
      }
    },
  };
  const sourceOrigin = record => ({ entityId: record.id, sessionId: record.sessionId ?? 'source-one', title: 'Source conversation', deleted: false });
  const baseResult = () => ({ ...empty(), sources: [sourceOrigin(fixture())], partitions: [{ scope: 'project', scopeKey: 'D:/sample' }, { scope: 'daily', scopeKey: '["","2026-11-26"]' }, { scope: 'daily', scopeKey: '["","2026-10-13"]' }] });
  const profileDocuments = [...documents];
  const respond = args => {
    if (args.action === 'profileHistory') return { versions: profileDocuments.map(({ sections, ...version }) => version), currentVersionId: profileDocuments[0]?.id ?? null };
    if (args.action === 'profileDocument') return { document: args.versionId ? profileDocuments.find(doc => doc.id === args.versionId) ?? null : profileDocuments[0] ?? null };
    if (args.action === 'profileSave') {
      const current = profileDocuments[0];
      if (args.expectedVersionId !== (current?.id ?? null)) throw new Error('CONFLICT: profile document version changed');
      assert.equal(args.sections.length, 5);
      const document = { id: 'manual-' + profileDocuments.length, major: current?.major ?? 0, minor: (current?.minor ?? 0) + 1, createdAt: 3, source: 'manual', sections: args.sections.map(item => ({ ...item })) };
      profileDocuments.unshift(document);
      return { document };
    }
    if (args.action === 'candidate') return { ...baseResult(), candidate: candidates.find(item => item.id === args.id) };
    if (args.action === 'audit') return { ...baseResult(), entries };
    if (args.action === 'list') {
      const match = item => (!args.scope || item.scope === args.scope)
        && (!args.scopeKey || item.scopeKey === args.scopeKey)
        && (!args.profileSessionId || item.scope === 'global'
          || (item.scope === 'session' && item.scopeKey === args.profileSessionId && item.kind === 'fact'
            && ['current_focus', 'recent_activity'].includes(item.profileSection)))
        && (!args.sourceSessionId || sourceOrigin(item).sessionId === args.sourceSessionId)
        && (!args.date || (item.scope === 'daily' && JSON.parse(item.scopeKey)[1] === args.date))
        && (!args.status
          || (args.status === 'hot' && ['active', 'waiting'].includes(item.status ?? 'active'))
          || (args.status === 'cold' && ['done', 'abandoned', 'reference'].includes(item.status ?? 'active'))
          || (item.status ?? 'active') === args.status)
        && (!args.query || `${item.title} ${item.content} ${item.topicKey ?? ''} ${item.projectTag ?? ''}`.includes(args.query));
      const memories = records.filter(item => match(item) && (args.includeDeleted || !item.deletedAt));
      const pending = candidates.filter(item => item.status === 'pending' && match(item));
      const offset = args.offset ?? 0;
      return { ...baseResult(), memories: memories.slice(offset, offset + 50), candidates: pending.slice(offset, offset + 50),
        origins: [...memories, ...pending].map(sourceOrigin), total: memories.length, candidateTotal: pending.length };
    }
    if (args.action === 'reject') {
      candidates.find(item => item.id === args.id).status = 'rejected';
      return baseResult();
    }
    if (args.action === 'forget') {
      Object.assign(records.find(item => item.id === args.id), { deletedAt: 3, revision: 2 });
      return baseResult();
    }
    if (args.action === 'forgetBatch') {
      let forgottenCount = 0;
      for (const id of args.ids ?? []) {
        const memory = records.find(item => item.id === id && !item.deletedAt);
        if (memory) { memory.deletedAt = 3; memory.revision++; forgottenCount++; }
      }
      return { ...baseResult(), forgottenCount };
    }
    if (args.action === 'archiveBatch') {
      let updatedCount = 0;
      for (const id of args.ids ?? []) {
        const memory = records.find(item => item.id === id && !item.deletedAt);
        if (memory) { memory.status = args.status ?? 'done'; memory.revision++; updatedCount++; }
      }
      return { ...baseResult(), updatedCount };
    }
    if (args.action === 'forgetFiltered') {
      let forgottenCount = 0;
      for (const memory of records) {
        if (!memory.deletedAt && (!args.scope || memory.scope === args.scope)) {
          memory.deletedAt = 3; memory.revision++; forgottenCount++;
        }
      }
      return { ...baseResult(), forgottenCount };
    }
    if (args.action === 'restore') {
      const memory = records.find(item => item.id === args.id);
      delete memory.deletedAt;
      memory.revision++;
      return { ...baseResult(), memory: { ...memory } };
    }
    if (args.action === 'update') {
      const memory = records.find(item => item.id === args.id);
      assert.equal(args.revision, memory.revision, 'host revision contract');
      Object.assign(memory, { title: args.title ?? memory.title, content: args.content ?? memory.content, kind: args.kind ?? memory.kind, pinned: args.pinned ?? memory.pinned, status: args.status ?? memory.status, revision: memory.revision + 1 });
      return { ...baseResult(), memory: { ...memory } };
    }
    if (args.action === 'save' || args.action === 'accept') {
      if (args.action === 'accept') candidates.find(item => item.id === args.id).status = 'accepted';
      const memory = fixture('created', { title: args.title, content: args.content, scope: args.scope, scopeKey: args.scopeKey });
      records.unshift(memory);
      return { ...baseResult(), memory };
    }
    throw new Error(`Unexpected host action: ${args.action}`);
  };
  const settingsState = { enabled: false, sessionIds: [], assistantCrossProjectRead: false, ...(initialProps.settings ?? {}) };
  delete initialProps.settings;
  const api = {
    async manageMemory(args) {
      calls.push(args);
      const overridden = intercept?.(args, respond);
      return overridden === undefined ? respond(args) : overridden;
    },
    personalProfileHistory(profileSessionId) { return api.manageMemory({ action: 'profileHistory', profileSessionId }); },
    personalProfileDocument(profileSessionId, versionId) { return api.manageMemory({ action: 'profileDocument', profileSessionId, versionId }); },
    personalProfileSave(args) { return api.manageMemory(args); },
    async memorySettingsGet(id) { return { ...settingsState, assistant: settingsState.assistant && id === initialProps.sessionId, sessionIds: [...settingsState.sessionIds] }; },
    async memorySettingsSet(args) {
      // The host merges a partial update and echoes the stored value back.
      calls.push({ action: 'settings', ...args });
      if (args.sessionIds) settingsState.sessionIds = [...args.sessionIds];
      if (args.sessionEnrollment) {
        const { id, enrolled } = args.sessionEnrollment;
        const others = settingsState.sessionIds.filter((existing) => existing !== id);
        settingsState.sessionIds = enrolled && !others.includes(id) ? [id, ...others] : others;
      }
      if (typeof args.enabled === 'boolean') settingsState.enabled = args.enabled;
      if (typeof args.assistantEnabled === 'boolean') settingsState.assistantEnabled = args.assistantEnabled;
      if (typeof args.assistantCrossProjectRead === 'boolean') settingsState.assistantCrossProjectRead = args.assistantCrossProjectRead;
      return { ...settingsState, sessionIds: [...settingsState.sessionIds] };
    },
  };
  const useAppStore = select => select({ sessions });
  useAppStore.getState = () => ({ refreshNotifications: async () => {} });
  const jsx = (type, props) => typeof type === 'function' ? type(props) : ({ type, props });
  const require = name => {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
    if (name === 'react-i18next') return { useTranslation: () => ({ i18n: { language: 'en' }, t: translate }) };
    if (name === './PersonalProfileDocument' || name === './personal-profile' || name === './use-personal-profile-document') {
      const extension = name === './PersonalProfileDocument' ? 'tsx' : 'ts';
      const module = {};
      const code = ts.transpileModule(readFileSync(new URL(`../src/components/${name.slice(2)}.${extension}`, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
      new Function('require', 'exports', code)(require, module);
      return module;
    }
    if (name.endsWith('/api')) return { api };
    if (name.endsWith('/blocking-overlay')) return { useBlockingOverlay() {} };
    if (name.endsWith('/app-store')) return { useAppStore };
    if (name.endsWith('/CentralDialog')) return { CentralDialog: 'CentralDialog' };
    if (name.endsWith('/Markdown')) return { Markdown: 'Markdown' };
    if (name.endsWith('/ui')) return { Button: 'Button', Input: 'Input', Textarea: 'Textarea' };
    if (name.endsWith('.css')) return {};
    throw new Error(`Unexpected test import: ${name}`);
  };
  const exported = {};
  const source = readFileSync(fileURLToPath(new URL('../src/components/UnifiedMemoryManager.tsx', import.meta.url)), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  new Function('require', 'exports', code)(require, exported);
  const before = { document: globalThis.document, HTMLElement: globalThis.HTMLElement };
  globalThis.HTMLElement = class HTMLElement {};
  const listeners = new Map();
  globalThis.document = { activeElement: null, addEventListener(type, handler) { listeners.set(type, handler); }, removeEventListener(type) { listeners.delete(type); } };
  const props = { ...initialProps, onClose: () => closed++ };
  const profileComponent = profileOnly ? require('./PersonalProfileDocument').PersonalProfileDocument : null;
  function render() {
    cursor = 0;
    tree = profileComponent ? profileComponent({ ...props, refreshKey: props.refreshKey ?? 0, memories: records, loading: false, loaded: true, busy: false,
      labelSection: section => translate(({ work_learning: 'memoryManager.profileWorkLearning', personal: 'memoryManager.profilePersonal', stable_preferences: 'memoryManager.profileStablePreferences', current_focus: 'memoryManager.profileCurrentFocus', recent_activity: 'memoryManager.profileRecentActivity' })[section]),
      renderTimestamp: value => String(value) }) : exported.UnifiedMemoryManager(props);
    return tree;
  }
  async function flush() {
    // Drain chained host promises and effects without timers or a live desktop.
    for (let pass = 0; pass < 8; pass++) {
      render();
      while (effects.length) effects.shift()();
      await Promise.resolve();
      await Promise.resolve();
    }
  }
  function walk(root) {
    if (!root || typeof root !== 'object') return [];
    if (Array.isArray(root)) return root.flatMap(walk);
    return [root, ...walk(root.props?.children)];
  }
  const nodes = () => walk(tree);
  function text(root) {
    if (root == null || typeof root === 'boolean') return '';
    if (typeof root !== 'object') return String(root);
    return Array.isArray(root) ? root.map(text).join('') : text(root.props?.children);
  }
  function button(label) {
    const found = nodes().find(node => ['Button', 'button'].includes(node.type)
      && (text(node) === label || node.props['aria-label'] === label
        || walk(node.props.children).some(child => child.type === 'strong' && text(child) === label)
        || (node.props.children?.[0] === label)));
    assert.ok(found, `Missing button: ${label}`);
    return found;
  }
  async function click(label) {
    const target = button(label);
    assert.ok(!target.props.disabled, `Disabled button: ${label}`);
    target.props.onClick?.({ preventDefault() {}, stopPropagation() {} });
    await flush();
  }
  async function change(label, value) {
    const field = nodes().find(node => node.props?.['aria-label'] === label);
    assert.ok(field, `Missing field: ${label}`);
    field.props.onChange({ target: { value } });
    await flush();
  }
  const reading = () => nodes().find(node => node.type === 'Markdown')?.props.source;
  const rows = () => nodes().filter(node => String(node.props?.className).split(' ').includes('memory-manager-row'));
  const unmount = () => { unmounted = true; for (const slot of slots) slot?.cleanup?.(); };
  const close = () => {
    unmount();
    globalThis.document = before.document;
    globalThis.HTMLElement = before.HTMLElement;
  };
  function focusDialog(dialog) { nodes().find(node => node.props.role === 'dialog').props.ref.current = dialog; }
  function keydown(event) { listeners.get('keydown')?.(event); }
  return { flush, nodes, text, button, click, change, reading, rows, calls, records, profileDocuments, props, close, unmount, focusDialog, keydown, get lateUpdates() { return lateUpdates; }, get closed() { return closed; } };
}
async function run(options, body) {
  const h = harness(options);
  try { await h.flush(); await body(h); } finally { h.close(); }
}

const profilePreview = (h, section) => {
  const preview = h.nodes().find(node => node.props['data-profile-section'] === section);
  assert.ok(preview, `Missing profile preview: ${section}`);
  return preview;
};
const profileEditor = h => {
  const editors = h.nodes().filter(node => node.type === 'Textarea');
  assert.equal(editors.length, 1, 'only the active chapter is editable');
  return editors[0];
};
const profileKeyEvent = (key, overrides = {}) => ({
  key, shiftKey: false, nativeEvent: { isComposing: false, keyCode: 0 },
  prevented: false, stopped: false,
  preventDefault() { this.prevented = true; },
  stopPropagation() { this.stopped = true; },
  ...overrides,
});
async function editChapter(h, section = 'personal') {
  const preview = profilePreview(h, section);
  assert.equal(preview.props.role, 'button');
  assert.equal(preview.props.tabIndex, 0);
  preview.props.onDoubleClick({ target: { closest: () => null } });
  await h.flush();
}
async function pressChapter(h, key = 'Enter', overrides) {
  const event = profileKeyEvent(key, overrides);
  profileEditor(h).props.onKeyDown(event);
  // Model bubbling to the real manager's dialog-level Escape listener.
  if (!event.stopped) h.keydown(event);
  await h.flush();
  return event;
}

test('opening a library selects the first record in Markdown; explicit editing can be cancelled', () => run({}, async h => {
  assert.equal(h.reading(), fixture().content);
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  await h.click('Rule one');
  await h.click('Edit');
  await h.change('Title', 'Unsaved title');
  await h.change('Content', 'Unsaved body');
  await h.click('Cancel');
  assert.equal(h.reading(), fixture().content);
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  assert.equal(h.calls.some(call => call.action === 'update'), false);
}));

test('edit/save uses the revision contract and returns to stored Markdown', () => run({}, async h => {
  await h.click('Rule one');
  await h.click('Edit');
  await h.change('Content', '## Updated\n\nMaintained rule.');
  await h.click('Save');
  assert.equal(h.calls.find(call => call.action === 'update').revision, 1);
  assert.equal(h.reading(), '## Updated\n\nMaintained rule.');
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
}));

test('failed update preserves the editable draft and exposes an error', () => run({ intercept: args => {
  if (args.action === 'update') return Promise.reject(new Error('revision conflict'));
} }, async h => {
  await h.click('Rule one');
  await h.click('Edit');
  await h.change('Content', 'Retain this draft');
  await h.click('Save');
  assert.equal(h.nodes().find(node => node.type === 'Textarea').props.value, 'Retain this draft');
  assert.ok(h.nodes().some(node => node.props.role === 'alert'));
}));

test('ten-row pages cross the host response window without skipping records', () => run({ records: Array.from({ length: 61 }, (_, i) => fixture(String(i))) }, async h => {
  assert.equal(h.rows().length, 10);
  for (let page = 1; page <= 6; page++) {
    await h.click('Next');
    assert.ok(h.text(h.rows()[0]).startsWith(`Rule ${page * 10}`));
    assert.equal(h.rows().length, page === 6 ? 1 : 10);
  }
  assert.ok(h.button('Next').props.disabled);
  await h.click('Previous');
  assert.ok(h.text(h.rows()[0]).startsWith('Rule 50'));
}));

const daily = (id, day, project = '') => fixture(id, { scope: 'daily', scopeKey: JSON.stringify([project, day]), title: `Daily ${id}` });

test('a day filter narrows daily memories and keeps the scope honest', () => run({
  records: [daily('a', '2026-11-26'), daily('b', '2026-10-13'), fixture('p')],
}, async h => {
  await h.change('Day', '2026-11-26');
  const narrowed = h.calls.filter(call => call.action === 'list').at(-1);
  assert.equal(narrowed.date, '2026-11-26');
  // Picking a day is a daily-memory question, so the list heading follows it.
  assert.equal(narrowed.scope, 'daily');
  assert.ok(h.rows().every(row => h.text(row).startsWith('Daily a')));
  await h.change('Day', '');
  const cleared = h.calls.filter(call => call.action === 'list').at(-1);
  assert.equal(cleared.date, undefined);
  assert.equal(h.rows().length, 2);
}));

test('the source conversation occupies its own metadata row', () => run({ records: [fixture('one')] }, async h => {
  const facts = h.nodes().find(node => String(node.props?.className).split(' ').includes('memory-manager-facts'));
  assert.ok(facts);
  const [first] = facts.props.children;
  assert.ok(String(first.props.className).includes('memory-manager-fact-wide'));
  assert.equal(first.props.children[1].props.children, 'Source conversation');
}));

test('scope, partition, source and search survive paging together', () => run({ records: Array.from({ length: 14 }, (_, i) => fixture(String(i))) }, async h => {
  await h.click('Project memory');
  await h.change('Partition', 'D:/sample');
  await h.change('Source conversation', 'source-one');
  await h.change('Search memories', 'Rule');
  await h.click('Search');
  await h.click('Next');
  const call = h.calls.filter(call => call.action === 'list').at(-1);
  assert.equal(call.scope, 'project');
  assert.equal(call.scopeKey, 'D:/sample');
  assert.equal(call.sourceSessionId, 'source-one');
  assert.equal(call.query, 'Rule');
  assert.equal(call.offset, 10);
}));

test('creation requires a partition, saves in that partition and opens the saved record', () => run({}, async h => {
  await h.click('Project memory');
  await h.click('Add memory');
  assert.ok(h.nodes().some(node => node.props.role === 'alert'));
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  await h.change('Partition', 'D:/sample');
  await h.click('Add memory');
  await h.change('Title', 'New rule');
  await h.change('Content', '## New\n\nProject rule.');
  await h.click('Save');
  const call = h.calls.find(call => call.action === 'save');
  assert.equal(call.scope, 'project');
  assert.equal(call.scopeKey, 'D:/sample');
  assert.equal(h.reading(), '## New\n\nProject rule.');
}));

const candidate = (id, overrides = {}) => ({ ...fixture(id), status: 'pending', sessionId: 'source-one', ...overrides });
test('a memory-enabled worker has no personal profile entry', () => run({
  sessionId: 'worker', settings: { enabled: true, sessionIds: ['worker'], assistant: false },
}, async h => {
  assert.equal(h.nodes().some(n => n.type === 'button' && h.text(n) === 'Personal profile'), false);
}));

test('changing the managed session discards the assistant profile and its selection', () => run({
  sessionId: 'assistant', settings: { assistant: true },
  records: [fixture('personal', { scope: 'global', scopeKey: '' })],
}, async h => {
  await h.click('Personal profile');
  assert.equal(h.rows().length, 0);
  assert.ok(h.nodes().some(n => n.props.className === 'memory-profile-document'));
  h.props.sessionId = 'worker';
  await h.flush();
  assert.equal(h.calls.at(-1).sourceSessionId, 'worker');
  assert.equal(h.reading(), undefined);
  assert.equal(h.rows().length, 0);
  assert.ok(!h.nodes().some(n => h.text(n) === 'Personal profile'));
}));

test('profile distinguishes failed reads from an empty list and retries', () => {
  let failed = true;
  return run({ sessionId: 'assistant', settings: { assistant: true }, records: [],
    intercept: args => args.status === 'active' && failed ? Promise.reject(new Error('offline')) : undefined,
  }, async h => {
    await h.click('Personal profile');
    assert.ok(h.nodes().some(n => n.props.role === 'alert'));
    assert.ok(!h.nodes().some(n => h.text(n) === 'No saved details in this section yet.'));
    failed = false;
    await h.click('Refresh');
    assert.ok(h.nodes().some(n => h.text(n) === 'No saved details in this section yet.'));
  });
});

test('assistant profile edits a document without altering legacy memory; records retain delete and restore', () => run({
  sessionId: 'assistant', settings: { assistant: true },
  records: [fixture('project'), ...['waiting', 'reference', 'done', 'abandoned'].map(status => fixture(status, { scope: 'global', scopeKey: '', status })),
    fixture('deleted', { scope: 'global', deletedAt: 3 }),
    fixture('tone', { scope: 'global', scopeKey: '', content: 'Use short replies.', kind: 'preference' })],
  candidates: [candidate('pending', { scope: 'global', scopeKey: '' })],
}, async h => {
  await h.click('Personal profile');
  assert.equal(h.rows().length, 0);
  assert.ok(h.nodes().some(n => n.props.className === 'memory-profile-document'));
  assert.equal(h.reading(), 'Use short replies.');
  assert.equal(h.nodes().some(n => n.type === 'footer' || n.type === 'details'), false);
  await editChapter(h);
  assert.equal(h.nodes().filter(node => node.type === 'Textarea').length, 1);
  assert.ok(!h.nodes().some(node => node.props['aria-label'] === 'Type'));
  await h.change('Personal background', 'Use detailed replies.');
  await pressChapter(h);
  assert.equal(h.reading(), 'Use detailed replies.');
  assert.equal(h.calls.find(call => call.action === 'profileSave').expectedVersionId, null);
  await h.click('Long-term user memory');
  await h.click('Rule tone');
  await h.click('Delete');
  await h.click('Confirm deletion');
  assert.equal(h.calls.filter(c => c.action === 'forget').at(-1).revision, 1);
  assert.ok(!h.rows().some(row => h.text(row).startsWith('Rule tone')));
  await h.click('Long-term user memory');
  const showDeleted = h.nodes().find(n => n.type === 'label' && h.text(n) === 'Show deleted').props.children[0];
  showDeleted.props.onChange({ target: { checked: true } });
  await h.flush();
  await h.click('Rule tone');
  await h.click('Restore');
  await h.click('Personal profile');
  assert.equal(h.rows().length, 0);
  assert.ok(h.nodes().some(n => n.props.className === 'memory-profile-document'));
  assert.equal(h.reading(), 'Use detailed replies.');
  assert.equal(h.records.find(record => record.id === 'tone').content, 'Use short replies.');
  await h.click('Awaiting confirmation');
  await h.click('Rule pending');
  await h.click('Confirm and save');
  await h.click('Personal profile');
  assert.equal(h.rows().length, 0);
  assert.equal(h.nodes().filter(n => n.type === 'Markdown').length, 1);
  assert.equal(h.nodes().some(n => n.type === 'footer' || n.type === 'details'), false);
}));

test('profile includes this assistant focus and discussion without promoting them to global facts', () => run({
  sessionId: 'assistant', settings: { assistant: true },
  records: [
    fixture('style', { scope: 'global', kind: 'preference', profileSection: 'stable_preferences', content: 'Use concise replies.' }),
    ...['AsterDesk', 'Companion Orb', 'AI job search'].map((name, i) => fixture(`focus-${i}`, {
      scope: 'session', scopeKey: 'assistant', kind: 'fact', profileSection: 'current_focus', content: `Discussing ${name}.`,
    })),
    fixture('store', { scope: 'session', scopeKey: 'assistant', kind: 'fact', profileSection: 'recent_activity', content: 'Discussed iOS and App Store.' }),
    fixture('foreign', { scope: 'session', scopeKey: 'other', kind: 'fact', profileSection: 'recent_activity', content: 'Other assistant discussion.' }),
    fixture('worker', { scope: 'project', kind: 'fact', profileSection: 'recent_activity', content: 'Worker report.' }),
  ],
}, async h => {
  await h.click('Personal profile');
  const request = h.calls.filter(call => call.action === 'list').at(-1);
  assert.equal(request.profileSessionId, 'assistant');
  assert.equal(request.scope, undefined);
  const passages = () => h.nodes().filter(n => n.type === 'Markdown').map(n => n.props.source);
  assert.deepEqual(passages(), ['Use concise replies.', 'Discussing AsterDesk.', 'Discussing Companion Orb.', 'Discussing AI job search.', 'Discussed iOS and App Store.']);
  const within = node => Array.isArray(node) ? node.flatMap(within)
    : node && typeof node === 'object' ? [node, ...within(node.props?.children)] : [];
  const activity = h.nodes().find(n => n.props.className === 'memory-profile-entry'
    && within(n).some(child => child.type === 'Markdown' && child.props.source === 'Discussed iOS and App Store.'));
  assert.ok(activity);
  assert.equal(h.nodes().some(n => n.type === 'footer' || n.type === 'details'), false);
  await editChapter(h, 'recent_activity');
  assert.equal(h.nodes().filter(n => n.type === 'Textarea').length, 1);
  await h.change('Recent activity', 'Discussed App Store review requirements.');
  await pressChapter(h);
  const update = h.calls.find(call => call.action === 'profileSave');
  assert.equal(update.sections.find(chapter => chapter.section === 'recent_activity').content, 'Discussed App Store review requirements.');
  assert.equal(h.calls.some(call => call.action === 'update'), false);
  assert.ok(passages().includes('Discussed App Store review requirements.'));
}));

for (const action of ['accept', 'reject']) {
  test(`candidate deep link opens its requested record and supports ${action}`, () => run({
    candidateId: 'target', candidates: [candidate('first'), candidate('target', { content: 'Requested candidate' })],
  }, async h => {
    assert.equal(h.reading(), 'Requested candidate');
    assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
    await h.click(action === 'accept' ? 'Confirm and save' : 'Reject');
    assert.equal(h.calls.find(call => call.action === action).id, 'target');
    if (action === 'accept') assert.equal(h.reading(), 'Requested candidate');
    else assert.ok(h.text(h.nodes().find(node => node.props.role === 'status')).includes('rejected'));
  }));
}

test('an already processed candidate shows the existing notice', () => run({ candidateId: 'done', candidates: [candidate('done', { status: 'accepted' })] }, async h => {
  assert.ok(h.nodes().some(node => node.props.role === 'status' && h.text(node).includes('already been processed')));
  assert.equal(h.nodes().some(node => ['Button', 'button'].includes(node.type) && h.text(node) === 'Confirm and save'), false);
}));

test('delete requires confirmation and deleted records can be restored', () => run({}, async h => {
  await h.click('Rule one');
  await h.click('Delete');
  assert.equal(h.calls.some(call => call.action === 'forget'), false);
  await h.click('Confirm deletion');
  const toggle = h.nodes().find(node => node.type === 'label' && h.text(node) === 'Show deleted').props.children[0];
  toggle.props.onChange({ target: { checked: true } });
  await h.flush();
  await h.click('Rule one');
  assert.equal(h.nodes().some(node => ['Button', 'button'].includes(node.type) && h.text(node) === 'Edit'), false);
  await h.click('Restore');
  assert.equal(h.calls.find(call => call.action === 'restore').revision, 2);
  assert.equal(h.reading(), fixture().content);
  h.button('Edit');
}));

test('audit has its own compact pages and back navigation returns to the list state', () => run({ entries: Array.from({ length: 12 }, (_, id) => ({ id, ts: 1, kind: 'memory_updated' })) }, async h => {
  await h.click('Rule one');
  assert.ok(h.nodes().some(node => String(node.props.className).includes('memory-manager-detail-open')));
  await h.click('Back to memories');
  assert.equal(h.nodes().some(node => String(node.props.className).includes('memory-manager-detail-open')), false);
  await h.click('Audit');
  assert.equal(h.nodes().filter(node => node.type === 'article').length, 10);
  await h.click('Next');
  assert.equal(h.nodes().filter(node => node.type === 'article').length, 2);
}));

test('a late initial list response cannot replace a new memory draft', async () => {
  const response = deferred();
  await run({ intercept: (args, respond) => args.action === 'list' ? response.promise.then(() => respond(args)) : undefined }, async h => {
    await h.click('Add memory');
    await h.change('Title', 'Draft while loading');
    response.resolve();
    await h.flush();
    assert.equal(h.nodes().find(node => node.props['aria-label'] === 'Title').props.value, 'Draft while loading');
    assert.equal(h.nodes().some(node => ['Button', 'button'].includes(node.type) && h.text(node) === 'Edit'), false);
  });
});


test('refresh keeps an unsaved create or failed edit draft', async () => {
  await run({}, async h => {
    await h.click('Add memory');
    await h.change('Title', 'New unsaved title');
    await h.change('Content', 'New unsaved body');
    await h.click('Refresh');
    assert.equal(h.nodes().find(node => node.props['aria-label'] === 'Title')?.props.value, 'New unsaved title');
    assert.equal(h.nodes().find(node => node.type === 'Textarea')?.props.value, 'New unsaved body');
  });
  await run({ intercept: args => args.action === 'update' ? Promise.reject(new Error('revision conflict')) : undefined }, async h => {
    await h.click('Rule one');
    await h.click('Edit');
    await h.change('Content', 'Draft after conflict');
    await h.click('Save');
    await h.click('Refresh');
    assert.equal(h.nodes().find(node => node.type === 'Textarea')?.props.value, 'Draft after conflict');
  });
});

test('rejecting a candidate never arms actions for an unopened next candidate', () => run({
  candidateId: 'first', candidates: [candidate('first'), candidate('next')],
}, async h => {
  await h.click('Reject');
  assert.equal(h.nodes().some(node => ['Button', 'button'].includes(node.type) && h.text(node) === 'Reject'), false);
  assert.equal(h.reading(), undefined);
  await h.click('Rule next');
  h.button('Reject');
}));

test('back cannot hide an active edit; explicit cancel returns to safe list navigation', () => run({}, async h => {
  await h.click('Rule one');
  await h.click('Edit');
  await h.change('Content', 'Keep this open');
  assert.equal(h.button('Back to memories').props.disabled, true);
  assert.equal(h.nodes().find(node => node.type === 'Textarea').props.value, 'Keep this open');
  await h.click('Cancel');
  await h.click('Back to memories');
  assert.equal(h.nodes().some(node => String(node.props.className).includes('memory-manager-detail-open')), false);
}));


test('Tab from the reading heading follows natural order while dialog boundaries wrap', () => run({}, async h => {
  let focused;
  const element = label => ({ getClientRects: () => [1], focus() { focused = label; } });
  const first = element('first'), last = element('last'), heading = element('heading');
  const inside = new Set([first, last, heading]);
  h.focusDialog({ querySelectorAll: () => [first, last], contains: node => inside.has(node) });
  function press(active, shiftKey = false) {
    globalThis.document.activeElement = active;
    let prevented = false;
    h.keydown({ key: 'Tab', shiftKey, preventDefault() { prevented = true; } });
    return prevented;
  }
  assert.equal(press(heading), false, 'programmatically focused heading stays in natural tab order');
  assert.equal(press(last), true);
  assert.equal(focused, 'first');
  assert.equal(press(first, true), true);
  assert.equal(focused, 'last');
  assert.equal(press(element('outside')), true);
  assert.equal(focused, 'first');
}));


test('record metadata stays visible without a disclosure control', () => run({}, async h => {
  await h.click('Rule one');
  const facts = h.nodes().find(node => node.type === 'dl' && String(node.props.className).includes('memory-manager-facts'));
  assert.ok(facts, 'metadata renders as a plain list');
  assert.equal(h.nodes().some(node => node.type === 'details' || node.type === 'summary'), false);
  assert.match(h.text(facts), /Source conversation/);
  await h.click('Edit');
  assert.equal(h.nodes().some(node => node.type === 'details' || node.type === 'summary'), false);
  assert.ok(h.nodes().some(node => node.type === 'select' && node.props['aria-label'] === 'Type'), 'type select stays reachable while editing');
  assert.ok(h.nodes().some(node => ['Input', 'input'].includes(node.type) && node.props.type === 'number'), 'confidence stays reachable while editing');
}));

test('a paused application switch is reported instead of silently ignored', () => run({ sessionId: 'live-1', sessions: [{ id: 'live-1' }], settings: { enabled: false, sessionIds: ['live-1'] } }, async h => {
  const switchOf = () => h.nodes().find(node => node.type === 'input' && node.props.role === 'switch');
  assert.equal(switchOf().props.checked, true, 'the switch reports enrollment, not the paused effect');
  const notice = h.nodes().find(node => String(node.props?.className).includes('memory-manager-paused'));
  assert.equal(h.text(notice), 'This conversation is enrolled, but memory is paused in Settings.');
  switchOf().props.onChange({ target: { checked: false } });
  await h.flush();
  assert.deepEqual(h.calls.at(-1), { action: 'settings', sessionEnrollment: { id: 'live-1', enrolled: false } }, 'un-enrolling sends only this conversation');
}));

test('active memory is one header control beside Close, not a separate settings block', () => run({ sessionId: 'live-1', sessions: [{ id: 'live-1' }], settings: { enabled: true, sessionIds: [] } }, async h => {
  const walk = root => Array.isArray(root) ? root.flatMap(walk) : root && typeof root === 'object' ? [root, ...walk(root.props?.children)] : [];
  const group = h.nodes().find(node => node.props?.role === 'group' && String(node.props.className).includes('memory-manager-header-actions'));
  assert.ok(group, 'settings render inside the dialog header');
  const inner = walk(group.props.children);
  assert.equal(inner.filter(node => node.type === 'input' && node.props.role === 'switch').length, 1, 'one switch instead of a switch plus an enrollment checkbox');
  assert.ok(inner.some(node => node.type === 'label' && h.text(node) === 'Use memory in this conversation'));
  assert.ok(inner.some(node => ['Button', 'button'].includes(node.type) && h.text(node) === 'Close'));
  assert.equal(h.nodes().some(node => String(node.props?.className).includes('memory-manager-settings')), false);
  const switchOf = () => h.nodes().find(node => node.type === 'input' && node.props.role === 'switch');
  switchOf().props.onChange({ target: { checked: true } });
  await h.flush();
  assert.deepEqual(h.calls.at(-1), { action: 'settings', sessionEnrollment: { id: 'live-1', enrolled: true } });
  assert.equal(switchOf().props.checked, true);
  switchOf().props.onChange({ target: { checked: false } });
  await h.flush();
  assert.deepEqual(h.calls.at(-1), { action: 'settings', sessionEnrollment: { id: 'live-1', enrolled: false } }, 'the dialog never sends the application-wide switch');
  assert.equal(switchOf().props.checked, false);
}));

test('status filter, structured metadata facts, and batch cleanup work end-to-end', () => run({
  records: [
    fixture('hot-1', { scope: 'daily', scopeKey: '["","2026-11-26"]', title: 'AsterDesk branch', status: 'active', topicKey: 'asterdesk/memory-v2', projectTag: 'AsterDesk' }),
    fixture('ref-1', { scope: 'daily', scopeKey: '["","2026-10-13"]', title: 'ROVAI notes', status: 'reference', topicKey: 'ref/rovai' }),
  ],
}, async h => {
  await h.click('AsterDesk branch');
  const facts = h.nodes().find(node => node.type === 'dl' && String(node.props.className).includes('memory-manager-facts'));
  assert.match(h.text(facts), /asterdesk\/memory-v2/);
  assert.match(h.text(facts), /AsterDesk/);

  await h.change('Status', 'reference');
  assert.equal(h.calls.filter(c => c.action === 'list').at(-1).status, 'reference');
  assert.equal(h.rows().length, 1);

  await h.change('Status', '');
  await h.click('Daily memory');
  await h.click('Batch clean');
  await h.click('Select page');
  await h.click('Archive (2)');
  assert.equal(h.calls.find(c => c.action === 'archiveBatch').ids.length, 2);

  await h.click('Clear filtered (2)');
  await h.click('Confirm clear (2)');
  assert.equal(h.calls.find(c => c.action === 'forgetFiltered').scope, 'daily');
  assert.equal(h.rows().length, 0);
}));

for (const target of ['category', 'session']) {
  test(`profile drops a stale later page after changing ${target}`, () => {
    const pending = deferred();
    return run({ sessionId: 'assistant', settings: { assistant: true },
      records: Array.from({ length: 101 }, (_, i) => fixture(`profile-${i}`, { scope: 'global', scopeKey: '' })),
      intercept: (args, respond) => args.status === 'active' && args.offset === 50 ? pending.promise.then(() => respond(args)) : undefined,
    }, async h => {
      await h.click('Personal profile');
      assert.ok(h.calls.some(c => c.status === 'active' && c.offset === 50));
      if (target === 'category') await h.click('Project memory');
      else { h.props.sessionId = 'worker'; await h.flush(); }
      pending.resolve();
      await h.flush();
      assert.ok(!h.nodes().some(n => n.props.className === 'memory-profile-document'));
      assert.equal(h.calls.filter(c => c.status === 'active' && c.offset === 100).length, 0);
    });
  });
}

test('profile refresh and edit cancellation retain the complete unfiltered document', () => run({
  sessionId: 'assistant', settings: { assistant: true },
  records: Array.from({ length: 61 }, (_, i) => fixture(`profile-${i}`, { scope: 'global', scopeKey: '', content: `Passage ${i}` })),
}, async h => {
  await h.click('Personal profile');
  assert.equal(h.nodes().filter(n => n.type === 'Markdown').length, 61);
  await editChapter(h);
  await h.change('Personal background', 'Unsaved prose');
  await pressChapter(h, 'Escape');
  assert.equal(h.nodes().filter(n => n.type === 'Markdown').length, 61);
  assert.ok(!h.nodes().some(n => n.type === 'Markdown' && n.props.source === 'Unsaved prose'));
  assert.ok(!h.nodes().some(n => n.props['aria-label'] === 'Search memories'));
  await h.click('Refresh');
  assert.equal(h.nodes().filter(n => n.type === 'Markdown').length, 61);
}));


test('profile omits source and record footer details and edits one chapter while preserving the atomic document', () => run({
  sessionId: 'assistant', settings: { assistant: true },
  records: [fixture('personal', { scope: 'global', scopeKey: '', kind: 'fact', profileSection: 'personal', content: 'Uses an iPhone.' }),
    fixture('focus', { scope: 'session', scopeKey: 'assistant', kind: 'fact', profileSection: 'current_focus', content: 'Exploring iOS distribution.' })],
}, async h => {
  await h.click('Personal profile');
  assert.equal(h.nodes().some(n => n.type === 'details' || n.type === 'footer'), false);
  const entry = h.nodes().find(n => n.props.className === 'memory-profile-entry');
  assert.equal(entry.props.children.props.children.props.source, 'Uses an iPhone.');
  await editChapter(h);
  await h.change('Personal background', 'Uses an iPhone for reading.');
  await pressChapter(h);
  assert.equal(h.calls.find(call => call.action === 'profileSave').expectedVersionId, null);
  assert.ok(h.nodes().some(n => n.type === 'Markdown' && n.props.source === 'Uses an iPhone for reading.'));
}));


const chapterNames = ['work_learning', 'personal', 'stable_preferences', 'current_focus', 'recent_activity'];
const profileVersion = (id, major, minor, content = 'Current chapter prose') => ({
  id, major, minor, createdAt: 1_798_000_000_000, source: minor ? 'manual' : 'compaction',
  sections: chapterNames.map(section => ({ section, content: section === 'personal' ? content : '' })),
});
const versionField = h => h.nodes().find(node => node.type === 'select' && node.props['aria-label'] === 'Version history');
const paragraphs = h => h.nodes().filter(node => node.type === 'Markdown').map(node => node.props.source);

test('versioned profile sequential chapter edits save atomic snapshots as v1.1 then v1.2 and cancel a draft', () => run({
  sessionId: 'assistant', settings: { assistant: true }, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await h.click('Personal profile');
  assert.equal(h.reading(), 'Current chapter prose');
  assert.equal(versionField(h).props.value, 'v1');
  await editChapter(h);
  assert.equal(profileEditor(h).props['aria-label'], 'Personal background');
  assert.ok(versionField(h).props.disabled);
  assert.equal(h.nodes().some(node => node.props['aria-label'] === 'Title'), false);
  await h.change('Personal background', '## Maintained prose');
  await pressChapter(h);
  const first = h.calls.find(call => call.action === 'profileSave');
  assert.equal(first.expectedVersionId, 'v1');
  assert.deepEqual(first.sections, chapterNames.map(section => ({ section, content: section === 'personal' ? '## Maintained prose' : '' })));
  assert.equal(h.profileDocuments[0].minor, 1);
  assert.ok(paragraphs(h).includes('## Maintained prose'));
  assert.ok(h.nodes().some(node => node.type === 'option' && h.text(node).includes('v1.1')));
  await editChapter(h, 'recent_activity');
  await h.change('Recent activity', 'Read a long book.');
  await pressChapter(h);
  const second = h.calls.filter(call => call.action === 'profileSave')[1];
  assert.equal(h.profileDocuments[0].minor, 2);
  assert.equal(second.expectedVersionId, h.profileDocuments[1].id);
  assert.deepEqual(second.sections, first.sections.map(chapter => chapter.section === 'recent_activity' ? { ...chapter, content: 'Read a long book.' } : chapter));
  assert.equal(first.sections.find(chapter => chapter.section === 'recent_activity').content, '', 'earlier snapshot stays immutable');
  await editChapter(h);
  await h.change('Personal background', 'Discard this draft');
  await pressChapter(h, 'Escape');
  assert.deepEqual(paragraphs(h), ['## Maintained prose', 'Read a long book.']);
  assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 2);
  assert.equal(h.calls.some(call => call.action === 'update' || call.action === 'save'), false);
}));

test('legacy profile starts v0.1 and keeps its original records unchanged', () => run({
  sessionId: 'assistant', profileOnly: true, records: [fixture('legacy', { profileSection: 'personal', content: 'Legacy paragraph' })],
}, async h => {
  assert.ok(versionField(h).props.disabled);
  assert.equal(h.reading(), 'Legacy paragraph');
  await editChapter(h);
  assert.equal(h.nodes().find(node => node.props['aria-label'] === 'Personal background').props.value, 'Legacy paragraph');
  await h.change('Personal background', 'Manual baseline');
  await pressChapter(h);
  assert.deepEqual([h.profileDocuments[0].major, h.profileDocuments[0].minor], [0, 1]);
  assert.equal(h.records[0].content, 'Legacy paragraph');
}));

test('historical profile is read-only, hides current sources, and returns to latest before editing', () => run({
  sessionId: 'assistant', profileOnly: true,
  documents: [profileVersion('v2', 2, 0, 'Latest prose'), profileVersion('v1', 1, 0, 'Older prose')],
}, async h => {
  await h.change('Version history', 'v1');
  assert.equal(h.reading(), 'Older prose');
  assert.ok(h.button('Edit').props.disabled);
  assert.ok(h.nodes().some(node => node.props.role === 'status' && h.text(node).includes('read-only')));
  assert.ok(!h.nodes().some(node => node.type === 'footer'));
  for (const section of chapterNames) {
    const preview = profilePreview(h, section);
    assert.equal(preview.props.role, undefined);
    assert.equal(preview.props.tabIndex, undefined);
    assert.equal(preview.props.onDoubleClick, undefined);
    assert.equal(preview.props.onKeyDown, undefined);
  }
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  await h.click('Return to latest');
  assert.equal(h.reading(), 'Latest prose');
  assert.ok(!h.button('Edit').props.disabled);
}));

test('OCC conflict preserves the complete draft and expected version even across refresh', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await editChapter(h);
  await h.change('Personal background', 'Keep my draft');
  h.profileDocuments.unshift(profileVersion('concurrent', 2, 0, 'Concurrent write'));
  await pressChapter(h);
  assert.equal(h.nodes().find(node => node.props['aria-label'] === 'Personal background').props.value, 'Keep my draft');
  assert.ok(h.nodes().some(node => node.props.role === 'alert' && h.text(node).includes('draft is preserved')));
  h.props.refreshKey = 1;
  await h.flush();
  assert.equal(h.nodes().find(node => node.props['aria-label'] === 'Personal background').props.value, 'Keep my draft');
  await pressChapter(h);
  assert.deepEqual(h.calls.filter(call => call.action === 'profileSave').map(call => call.expectedVersionId), ['v1', 'v1']);
  assert.equal(h.profileDocuments.length, 2);
  await pressChapter(h, 'Escape');
  h.props.refreshKey = 2;
  await h.flush();
  assert.equal(h.reading(), 'Concurrent write');
}));

for (const boundary of ['profileHistory', 'profileDocument', 'profileSave']) {
  test('profile ignores stale ' + boundary + ' results after a session switch', () => {
    const pending = deferred();
    let delay = true;
    return run({ sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
      intercept: (args, respond) => delay && args.profileSessionId === 'assistant' && args.action === boundary
        ? pending.promise.then(() => respond(args)) : undefined,
    }, async h => {
      if (boundary === 'profileSave') { await editChapter(h); await h.change('Personal background', 'Old session draft'); await pressChapter(h); }
      h.props.sessionId = 'new-assistant';
      delay = false;
      await h.flush();
      assert.equal(h.reading(), 'Current chapter prose');
      pending.resolve();
      await h.flush();
      assert.equal(h.reading(), 'Current chapter prose');
      assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
      assert.equal(h.nodes().some(node => node.props.role === 'alert'), false);
    });
  });
}

for (const boundary of ['profileHistory', 'profileDocument', 'profileSave']) {
  test('profile does not update state after unmount during ' + boundary, () => {
    const pending = deferred();
    return run({ sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
      intercept: (args, respond) => args.action === boundary ? pending.promise.then(() => respond(args)) : undefined,
    }, async h => {
      if (boundary === 'profileSave') { await editChapter(h); await h.change('Personal background', 'Pending save at unmount'); await pressChapter(h); }
      h.unmount();
      pending.resolve();
      for (let i = 0; i < 12; i++) await Promise.resolve();
      assert.equal(h.lateUpdates, 0);
    });
  });
}

test('profile enforces Unicode chapter and total limits without clipping drafts', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await editChapter(h);
  await h.change('Personal background', '😀'.repeat(20_001));
  assert.equal(profileEditor(h).props['aria-invalid'], true);
  assert.equal(profileEditor(h).props.value.length, 40_002, 'oversized draft is not clipped');
  await pressChapter(h);
  profileEditor(h).props.onBlur();
  await h.flush();
  assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 0);
  assert.ok(h.nodes().some(node => node.props.role === 'alert'));
  await h.change('Personal background', '😀'.repeat(20_000));
  assert.equal(profileEditor(h).props['aria-invalid'], undefined, 'Unicode scalars match Host counting');
  await pressChapter(h);
  for (const [section, label] of [['work_learning', 'Work and learning background'], ['stable_preferences', 'Stable preferences'], ['current_focus', 'Current focus']]) {
    await editChapter(h, section);
    await h.change(label, 'a'.repeat(20_000));
    await pressChapter(h);
  }
  assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 4);
  assert.equal(h.profileDocuments[0].sections.reduce((total, chapter) => total + Array.from(chapter.content).length, 0), 80_000);
  await editChapter(h, 'recent_activity');
  await h.change('Recent activity', 'x');
  assert.equal(profileEditor(h).props['aria-invalid'], true);
  await pressChapter(h);
  assert.equal(profileEditor(h).props.value, 'x');
  assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 4);
  await h.change('Recent activity', '');
  assert.equal(profileEditor(h).props['aria-invalid'], undefined);
  await pressChapter(h);
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 4, 'unchanged chapter creates no extra version');
}));

test('profile load failure retries latest without falsely rendering an empty profile', () => {
  let failed = true;
  return run({ sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
    intercept: args => args.action === 'profileHistory' && failed ? Promise.reject(new Error('offline')) : undefined,
  }, async h => {
    assert.ok(h.nodes().some(node => node.props.role === 'alert'));
    assert.ok(h.button('Edit').props.disabled);
    assert.equal(h.nodes().filter(node => node.type === 'h4').length, 0);
    failed = false;
    await h.click('Retry');
    assert.equal(h.reading(), 'Current chapter prose');
  });
});

test('profile top Edit opens work and learning; Enter and Space edit focused chapters and restore focus', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  let focused = '';
  h.nodes().find(node => node.type === 'article').props.ref.current = {
    querySelector: selector => ({ focus() { focused = selector; } }),
  };
  await h.click('Edit');
  assert.equal(profileEditor(h).props['aria-label'], 'Work and learning background');
  assert.equal(focused, 'textarea');
  assert.equal(h.nodes().some(node => node.type === 'form'), false);
  assert.equal(h.nodes().some(node => ['Button', 'button'].includes(node.type) && ['Save', 'Cancel'].includes(h.text(node))), false);
  await pressChapter(h, 'Escape');
  assert.equal(focused, '[data-profile-section="work_learning"]');
  for (const [key, section, label] of [['Enter', 'personal', 'Personal background'], [' ', 'recent_activity', 'Recent activity']]) {
    const preview = profilePreview(h, section);
    assert.equal(preview.props.role, 'button');
    assert.equal(preview.props.tabIndex, 0);
    assert.match(preview.props['aria-label'], new RegExp(label));
    for (const ignored of [
      profileKeyEvent(key, { target: {}, currentTarget: preview }),
      profileKeyEvent(key, { target: preview, currentTarget: preview, nativeEvent: { isComposing: true, keyCode: 0 } }),
      profileKeyEvent(key, { target: preview, currentTarget: preview, nativeEvent: { isComposing: false, keyCode: 229 } }),
      profileKeyEvent('a', { target: preview, currentTarget: preview }),
    ]) {
      preview.props.onKeyDown(ignored);
      await h.flush();
      assert.equal(ignored.prevented, false);
      assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
    }
    const event = profileKeyEvent(key, { target: preview, currentTarget: preview });
    preview.props.onKeyDown(event);
    await h.flush();
    assert.equal(event.prevented, true);
    assert.equal(event.stopped, true);
    assert.equal(profileEditor(h).props['aria-label'], label);
    assert.equal(focused, 'textarea');
    await pressChapter(h, 'Escape');
    assert.equal(focused, '[data-profile-section="' + section + '"]');
  }
  assert.equal(h.calls.some(call => call.action === 'profileSave'), false);
}));


test('profile Enter plus blur submits once, keeps the editor read-only, and blocks cancel while saving', () => {
  const pending = deferred();
  return run({ sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
    intercept: (args, respond) => args.action === 'profileSave' ? pending.promise.then(() => respond(args)) : undefined,
  }, async h => {
    await editChapter(h);
    await h.change('Personal background', 'Saved once');
    const editor = profileEditor(h);
    const enter = profileKeyEvent('Enter');
    editor.props.onKeyDown(enter);
    editor.props.onBlur();
    editor.props.onKeyDown(profileKeyEvent('Enter'));
    await h.flush();
    assert.equal(enter.prevented, true);
    assert.equal(enter.stopped, true);
    assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 1);
    assert.ok(versionField(h).props.disabled);
    assert.equal(profileEditor(h).props.readOnly, true);
    assert.ok(h.nodes().some(node => node.props.role === 'status' && h.text(node).includes('Saving')));
    await pressChapter(h, 'Escape');
    assert.equal(profileEditor(h).props.value, 'Saved once', 'pending save cannot be cancelled');
    profileEditor(h).props.onChange({ target: { value: 'Ignored pending change' } });
    h.props.refreshKey = 1;
    await h.flush();
    assert.equal(profileEditor(h).props.value, 'Saved once');
    pending.resolve();
    await h.flush();
    editor.props.onBlur();
    await h.flush();
    assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 1, 'late blur after success is also a no-op');
    assert.equal(h.reading(), 'Saved once');
    assert.ok(!h.button('Edit').props.disabled);
  });
});

test('intentionally empty saved chapters never fall back to legacy prose', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
  records: [fixture('legacy', { content: 'Legacy text must not reappear', profileSection: 'personal' })],
}, async h => {
  await editChapter(h);
  await h.change('Personal background', '');
  await pressChapter(h);
  assert.equal(paragraphs(h).length, 0);
  assert.equal(h.nodes().filter(node => node.props.className === 'memory-profile-section-empty').length, 5);
  assert.equal(h.profileDocuments[0].sections.every(chapter => chapter.content === ''), true);
}));

test('missing historical document shows a retryable error instead of live-record fallback', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v2', 2, 0), profileVersion('v1', 1, 0)],
  intercept: args => args.action === 'profileDocument' && args.versionId === 'v1' ? { document: null } : undefined,
}, async h => {
  await h.change('Version history', 'v1');
  assert.equal(paragraphs(h).length, 0);
  assert.ok(h.button('Edit').props.disabled);
  assert.ok(h.nodes().some(node => node.props.role === 'alert'));
  assert.equal(h.nodes().some(node => node.type === 'footer'), false);
  await h.click('Retry');
  assert.equal(h.reading(), 'Current chapter prose');
}));


const chapterLabels = ['Work and learning background', 'Personal background', 'Stable preferences', 'Current focus', 'Recent activity'];

test('double-click edits exactly the chosen chapter while every other chapter stays in preview', () => run({
  sessionId: 'assistant', profileOnly: true,
  documents: [{ ...profileVersion('v1', 1, 0), sections: chapterNames.map(section => ({ section, content: 'Preview ' + section })) }],
}, async h => {
  for (const [index, section] of chapterNames.entries()) {
    const preview = profilePreview(h, section);
    assert.equal(preview.props.onClick, undefined, 'a single click remains preview-only');
    preview.props.onDoubleClick({ target: { closest(selector) {
      assert.equal(selector, 'a,button,input,textarea,select,summary');
      return {};
    } } });
    await h.flush();
    assert.equal(h.nodes().some(node => node.type === 'Textarea'), false, 'interactive descendants do not start editing');
    await editChapter(h, section);
    assert.equal(profileEditor(h).props['aria-label'], chapterLabels[index]);
    assert.equal(profileEditor(h).props.value, 'Preview ' + section);
    assert.deepEqual(paragraphs(h), chapterNames.filter(name => name !== section).map(name => 'Preview ' + name));
    for (const other of chapterNames.filter(name => name !== section)) {
      const otherPreview = profilePreview(h, other);
      assert.equal(otherPreview.props.onDoubleClick, undefined, 'cannot start a second chapter draft');
      assert.equal(otherPreview.props.onKeyDown, undefined);
    }
    await pressChapter(h, 'Escape');
  }
  assert.equal(h.calls.some(call => call.action === 'profileSave'), false);
}));

test('Shift+Enter permits a newline and IME Enter never saves the active chapter', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await editChapter(h);
  await h.change('Personal background', 'First line');
  const shift = await pressChapter(h, 'Enter', { shiftKey: true });
  assert.equal(shift.prevented, false, 'browser default may insert the newline');
  assert.equal(shift.stopped, false);
  await h.change('Personal background', 'First line\nSecond line');
  for (const nativeEvent of [{ isComposing: true, keyCode: 13 }, { isComposing: false, keyCode: 229 }]) {
    const event = await pressChapter(h, 'Enter', { nativeEvent });
    assert.equal(event.prevented, false);
    assert.equal(event.stopped, false);
    assert.equal(profileEditor(h).props.value, 'First line\nSecond line');
  }
  assert.equal(h.calls.some(call => call.action === 'profileSave'), false);
  await pressChapter(h);
  assert.equal(h.reading(), 'First line\nSecond line');
  assert.equal(h.calls.filter(call => call.action === 'profileSave').length, 1);
}));

test('Escape discards the chapter without closing the manager; IME Escape only stops propagation', () => run({
  sessionId: 'assistant', settings: { assistant: true }, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await h.click('Personal profile');
  await editChapter(h);
  await h.change('Personal background', 'Discard this chapter');
  for (const nativeEvent of [{ isComposing: true, keyCode: 27 }, { isComposing: false, keyCode: 229 }]) {
    const event = await pressChapter(h, 'Escape', { nativeEvent });
    assert.equal(event.prevented, false);
    assert.equal(event.stopped, true);
    assert.equal(profileEditor(h).props.value, 'Discard this chapter');
    assert.equal(h.closed, 0);
  }
  const editor = profileEditor(h);
  const escape = await pressChapter(h, 'Escape');
  assert.equal(escape.prevented, true);
  assert.equal(escape.stopped, true);
  editor.props.onBlur();
  await h.flush();
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  assert.equal(h.reading(), 'Current chapter prose');
  assert.equal(h.closed, 0);
  assert.equal(h.calls.some(call => call.action === 'profileSave'), false);
  h.keydown(profileKeyEvent('Escape'));
  assert.equal(h.closed, 1, 'the dialog Escape listener is active outside the editor');
}));

test('change and blur in one batch save the latest chapter draft, not the last render', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await editChapter(h);
  const editor = profileEditor(h);
  editor.props.onChange({ target: { value: 'Intermediate text' } });
  editor.props.onChange({ target: { value: 'Latest unrendered text' } });
  editor.props.onBlur();
  await h.flush();
  const saves = h.calls.filter(call => call.action === 'profileSave');
  assert.equal(saves.length, 1);
  assert.equal(saves[0].expectedVersionId, 'v1');
  assert.deepEqual(saves[0].sections, chapterNames.map(section => ({ section, content: section === 'personal' ? 'Latest unrendered text' : '' })));
  assert.equal(h.reading(), 'Latest unrendered text');
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
}));

test('unchanged Enter, blur and reverted edits close without writing a profile version', () => run({
  sessionId: 'assistant', profileOnly: true, documents: [profileVersion('v1', 1, 0)],
}, async h => {
  await editChapter(h);
  await pressChapter(h);
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  await editChapter(h);
  profileEditor(h).props.onBlur();
  await h.flush();
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  await editChapter(h);
  await h.change('Personal background', 'Temporary edit');
  await h.change('Personal background', 'Current chapter prose');
  await pressChapter(h);
  assert.equal(h.nodes().some(node => node.type === 'Textarea'), false);
  await editChapter(h, 'work_learning');
  assert.equal(profileEditor(h).props.value, '', 'empty placeholders are editable too');
  await pressChapter(h);
  assert.equal(h.profileDocuments.length, 1);
  assert.equal(versionField(h).props.value, 'v1');
  assert.equal(h.calls.some(call => call.action === 'profileSave'), false);
}));

test('memory manager keeps Markdown prose in primary ink and non-Markdown copy in independent neutral panel gray', () => {
  const managerCss = readFileSync(new URL('../src/styles/memory-manager.css', import.meta.url), 'utf8');
  const profileCss = readFileSync(new URL('../src/components/PersonalProfileDocument.css', import.meta.url), 'utf8');
  assert.match(managerCss, /\.memory-manager-reading\s*\{[^}]*color:\s*var\(--ds-text-primary\)/);
  assert.match(managerCss, /\.memory-manager-reading\s+:where\(p,\s*small\)\s*\{\s*color:\s*inherit;\s*\}/);
  assert.match(managerCss, /:where\(\.memory-manager-dialog\)\s+:where\(p,\s*small\)\s*\{\s*color:\s*var\(--ds-panel-meta-ink\);\s*\}/);
  assert.doesNotMatch(managerCss, /var\(--ds-text-secondary\)/);
  assert.doesNotMatch(profileCss, /var\(--ds-text-secondary\)/);
  assert.doesNotMatch(managerCss, /\.memory-profile-record-info/);
  assert.match(profileCss, /\.memory-profile-inline-help\s*\{[^}]*color:\s*var\(--ds-panel-meta-ink\)/);
});

test('daily profile uses the evidence date and leaves earlier numbered versions readable', () => run({
  sessionId: 'assistant', profileOnly: true,
  documents: [{ ...profileVersion('day', 1, 0), source: 'daily', day: '2026-12-28' }, profileVersion('v1', 1, 0, 'Before update')],
}, async h => {
  const option = h.nodes().find(n => n.type === 'option' && n.props.value === 'day');
  assert.match(h.text(option), /2026-12-28/);
  assert.doesNotMatch(h.text(option), /v1\.0/);
  await h.change('Version history', 'v1');
  assert.equal(h.reading(), 'Before update');
  assert.ok(h.button('Edit').props.disabled);
}));
