import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const nativeRequire = createRequire(import.meta.url);
function load(relative, mocks = {}) {
  const source = readFileSync(new URL(relative, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, jsx: ts.JsxEmit.ReactJSX,
  }});
  const exports = {};
  new Function('require', 'exports', outputText)((id) => {
    if (id.startsWith('node:')) return nativeRequire(id);
    assert.ok(id in mocks, `Unexpected dependency: ${id}`);
    return mocks[id];
  }, exports);
  return exports;
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));
const react = { useRef: (current) => ({ current }), useState: (v) => [typeof v === 'function' ? v() : v, () => {}], useEffect: () => {} };
const registry = load('../electron/main/builtin-commands.ts');
const commands = registry.builtinComposerCommands();

function harness(text = '/goal build task', options = {}) {
  const state = { activeSessionId: 'source', runningSessions: {}, ...options.state };
  const calls = [], restored = [], sent = [], toasts = [];
  const editor = { text };
  const references = options.references ?? [];
  const draft = {
    ref: { current: editor }, fileReferencesRef: { current: references },
    draftSnapshot: (text) => ({ text, fileReferences: references.map((x) => ({ ...x })) }),
    clearDraftForKey: (key) => { calls.push(['clear', key]); editor.text = ''; },
    restoreDraftForKey: (key, value) => {
      restored.push([key, value]);
      if (!editor.text && (state.activeSessionId ?? 'home') === key) editor.text = value.text;
    },
    setValue: () => {}, setCursor: () => {},
  };
  const store = { getState: () => state };
  const hookRefs = []; let hookIndex = 0;
  const { useComposerSubmit } = load('../src/features/chat/composer/hooks/useComposerSubmit.ts', {
    react: { ...react, useRef: (current) => hookRefs[hookIndex++] ??= { current } }, '@asterdesk/shared': {
      canonicalThinkingLevel: (v) => v,
      serializeComposerFileReferences: (v) => v.trim(),
      serializeInlineComposerFileReferences: (v) => v.trim(),
    },
    '../../../../lib/referenced-image-cache': { loadReferencedImage: async () => {} },
    '../image-attachments': { isImageReference: () => false },
    '../../../../stores/app-store': { useAppStore: store },
    '../../../../lib/api': { api: {} },
    '../../../../lib/assistant-reply-quote': { getAssistantReplyQuote: () => null },
    '../../../../lib/composer-draft-cache': { draftKeyForSession: (id) => id ?? 'home', readComposerDraft: () => undefined },
    '../../../../lib/commands': {
      runPaletteCommand: async (id) => { calls.push(['configure', id]); await options.configure?.(); },
      runExtensionCommand: async () => { throw Error('not a mode command'); },
    },
    '../../../../hooks/use-composer-autocomplete': {
      resolveComposerCommand: async (name) => {
        await options.resolve?.();
        return commands.find((c) => c.name === name) ?? null;
      },
    },
    '../editor': { readEditorValue: (e) => e.text },
  });
  const render = () => { hookIndex = 0; return useComposerSubmit({
    value: text, draftKey: state.activeSessionId ?? 'home', activeSessionId: state.activeSessionId,
    modelReady: options.modelReady ?? true, sendBlocked: false, pasting: false,
    waitForPasting: () => null,
    activeFileReferences: references, t: (k) => k, draft,
    sendPrompt: async (...args) => { calls.push(['send']); sent.push(args); return options.send ? await options.send(...args) : true; },
    steerPrompt: async (...args) => { if (options.steer) return options.steer(...args); throw Error('mode prompt must not directly steer'); },
    showToast: (...args) => toasts.push(args),
  }); };
  return { state, editor, calls, restored, sent, toasts, submit: (...args) => render().submit(...args) };
}

test('only short plan/goal slash commands exist; Agent remains available in the palette', () => {
  assert.equal(commands.find((c) => c.name === 'goal').id, 'builtin.mode.goal');
  assert.equal(commands.find((c) => c.name === 'plan').id, 'builtin.mode.plan');
  for (const name of ['goal-mode', 'plan-mode', 'agent-mode', 'agent']) assert.equal(commands.find((c) => c.name === name), undefined);
  assert.equal(new Set(commands.map((c) => c.name)).size, commands.length);
  const palette = registry.builtinPaletteItems();
  assert.equal(palette.filter((c) => c.id === 'builtin.mode.goal').length, 1);
  assert.ok(palette.every((c) => !('slash' in c) && !('aliases' in c)));
});

for (const alias of ['goal', 'plan']) {
  test(`${alias}: clears before mode admission and preserves new typing while send waits`, async () => {
    const configure = deferred(), send = deferred();
    const h = harness(`/${alias} build task`, { configure: () => configure.promise, send: () => send.promise });
    const pending = h.submit();
    await tick();
    assert.equal(h.editor.text, '');
    assert.deepEqual(h.calls.map((x) => x[0]), ['clear', 'configure']);
    configure.resolve(); await tick();
    assert.equal(h.sent[0][0], 'build task');
    assert.equal(h.sent[0][1].text, 'build task');
    assert.equal(h.sent[0][2], 'source');
    h.editor.text = 'next message';
    send.resolve(true); await pending;
    assert.equal(h.editor.text, 'next message');
    assert.equal(h.calls.filter((c) => c[0] === 'clear').length, 1);
  });
}

test('mode-only command clears without sending an empty prompt', async () => {
  const h = harness('/goal', { modelReady: false }); await h.submit();
  assert.equal(h.editor.text, ''); assert.equal(h.sent.length, 0);
});

test('mode + body requires a model before clearing or configuring', async () => {
  const h = harness('/goal build task', { modelReady: false }); await h.submit();
  assert.equal(h.editor.text, '/goal build task'); assert.equal(h.calls.length, 0);
});

for (const failure of ['configure', 'throw', 'reject']) {
  test(`${failure}: restores the full command and attachment snapshot`, async () => {
    const h = harness('/goal build task', {
      references: [{ path: 'brief.md', name: 'brief.md' }],
      configure: async () => { if (failure === 'configure') throw Error('configure failed'); },
      send: async () => { if (failure === 'throw') throw Error('send failed'); return false; },
    });
    await h.submit();
    assert.equal(h.editor.text, '/goal build task');
    assert.equal(h.restored[0][1].text, '/goal build task');
    assert.equal(h.restored[0][1].fileReferences[0].path, 'brief.md');
  });
}

test('navigation while resolving commands does not configure or send into the next session', async () => {
  const gate = deferred(), h = harness('/goal work', { resolve: () => gate.promise });
  const pending = h.submit(); h.state.activeSessionId = 'other'; gate.resolve(); await pending;
  assert.equal(h.calls.length, 0);
});

test('navigation after configure keeps an existing session as the send owner', async () => {
  const gate = deferred(), h = harness('/goal work', { configure: () => gate.promise });
  const pending = h.submit(); await tick(); h.state.activeSessionId = 'other'; gate.resolve(); await pending;
  assert.equal(h.sent[0][2], 'source');
});

test('home draft is restored rather than sent into another selected session', async () => {
  const gate = deferred(), h = harness('/goal work', { state: { activeSessionId: null }, configure: () => gate.promise });
  const pending = h.submit(); await tick(); h.state.activeSessionId = 'other'; gate.resolve(); await pending;
  assert.equal(h.sent.length, 0); assert.equal(h.restored[0][0], 'home');
});

test('duplicate submit cannot send twice while admission is pending', async () => {
  const gate = deferred(), h = harness('/goal work', { configure: () => gate.promise });
  const pending = h.submit(); await tick(); await h.submit(); gate.resolve(); await pending;
  assert.equal(h.sent.length, 1);
});

test('Ctrl+Enter mode prompt in a running session waits for next-turn configuration', async () => {
  const h = harness('/goal work', { state: { runningSessions: { source: true } } });
  await h.submit('immediate'); assert.equal(h.sent[0][3], false);
});

function renderStatus(state) {
  const element = (type, props) => ({ type, props });
  const store = (selector) => selector(state);
  const { GoalStatusBar } = load('../src/components/GoalStatusBar.tsx', {
    react, 'react/jsx-runtime': { jsx: element, jsxs: element },
    'react-i18next': { useTranslation: () => ({ t: (key, options) => options ? `${key}:${JSON.stringify(options)}` : key }) },
    './icons': new Proxy({}, { get: (_, key) => key }),
    '../stores/app-store': { useAppStore: store },
    '../lib/elapsed-duration': load('../src/lib/elapsed-duration.ts'),
    '../lib/plan-mode-state': { isActivePlanExecution: (p) => ['queued', 'running'].includes(p.executionState) },
  });
  return GoalStatusBar();
}
const statusState = () => ({ activeSessionId: 's', sessions: [{ id: 's', mode: 'goal' }], pendingPlans: {}, planCheckpoints: {}, messages: [{ role: 'user', content: 'Build the CLI' }] });

test('goal status is visible before SubmitGoal and shows the submitted objective', () => {
  const result = renderStatus(statusState());
  assert.equal(result.props['data-goal-phase'], 'negotiating');
  assert.match(JSON.stringify(result), /Build the CLI/);
  assert.doesNotMatch(JSON.stringify(result), /goal.inProgress/);
});

test('pending approval is not rendered as approved execution', () => {
  const state = statusState(); state.pendingPlans.s = { kind: 'goal', status: 'pending', title: 'Review this goal' };
  const result = renderStatus(state);
  assert.equal(result.props['data-goal-phase'], 'approval');
  assert.match(JSON.stringify(result), /Review this goal/);
});

test('active execution controls become a persistent completion receipt', () => {
  const state = statusState(); state.sessions[0].mode = 'agent';
  state.planCheckpoints.s = { kind: 'goal', status: 'approved', executionState: 'running', title: 'Approved goal' };
  assert.match(JSON.stringify(renderStatus(state)), /goal.inProgress/);
  state.planCheckpoints.s.executionState = 'completed';
  state.planCheckpoints.s.resolvedAt = '2026-10-24T03:00:00Z';
  state.planCheckpoints.s.updatedAt = '2026-10-24T03:07:12Z';
  const receipt = renderStatus(state);
  assert.equal(receipt.props['data-goal-phase'], 'completed');
  assert.match(JSON.stringify(receipt), /goal.completed/);
  assert.match(JSON.stringify(receipt), /7/);
  assert.match(JSON.stringify(receipt), /12/);
  assert.doesNotMatch(JSON.stringify(receipt), /goal.stop|goal.edit|goal.clear/);
  assert.deepEqual(renderStatus(structuredClone(state)), receipt);
  state.planCheckpoints.s.executionState = 'interrupted';
  assert.equal(renderStatus(state), null);
  state.planCheckpoints.s.executionState = 'completed';
  state.sessions[0].mode = 'goal';
  assert.equal(renderStatus(state).props['data-goal-phase'], 'negotiating');
});

test('switching to another ordinary session does not leak the goal bar', () => {
  const state = statusState(); state.activeSessionId = 'other'; state.sessions.push({ id: 'other', mode: 'agent' });
  assert.equal(renderStatus(state), null);
});

for (const existingDraft of [null, { mode: 'agent', providerId: 'selected', modelId: 'selected-model', thinkingLevel: 'high', permissionMode: 'ask' }]) {
  test(`home mode changes preserve draft preferences and do not change global defaults (${existingDraft ? 'configured' : 'empty'})`, async () => {
    const settings = { defaultMode: 'agent' };
    let configured;
    const state = { activeSessionId: null, sessions: [], providers: [], settings,
      draftConfiguration: existingDraft,
      configureActiveSession: async (config) => { configured = config; },
    };
    const { runPaletteCommand } = load('../src/lib/commands.ts', {
      i18next: { default: { t: (key) => key } },
      './api': { api: { setSettings: () => { throw Error('global settings must not change'); } } },
      './fast-mode-command': { toggleSessionFastMode: async () => {} },
      '../stores/app-store': { useAppStore: { getState: () => state } },
      '@asterdesk/shared': { initialThinkingLevelForBinding: () => 'medium', modelIdsMatch: (a, b) => a === b },
      './session-model': { inheritedSessionModelBinding: () => ({ providerId: 'p', modelId: 'm' }) },
    });
    await runPaletteCommand('builtin.mode.goal');
    assert.equal(configured.mode, 'goal');
    assert.equal(configured.thinkingLevel, existingDraft?.thinkingLevel ?? 'medium');
    assert.equal(configured.providerId, existingDraft?.providerId);
    assert.equal(configured.permissionMode, existingDraft?.permissionMode);
    assert.equal(settings.defaultMode, 'agent');
  });
}

test('new typing during command lookup is never submitted or cleared as the old draft', async () => {
  const gate = deferred(), h = harness('/goal work', { resolve: () => gate.promise });
  const pending = h.submit(); h.editor.text = '/goal different work'; gate.resolve(); await pending;
  assert.equal(h.calls.length, 0); assert.equal(h.editor.text, '/goal different work');
});

test('a failed send requests recovery without clearing newer typing', async () => {
  const gate = deferred(), h = harness('/goal work', { send: () => gate.promise });
  const pending = h.submit(); await tick(); h.editor.text = 'new draft'; gate.resolve(false); await pending;
  assert.equal(h.editor.text, 'new draft');
  assert.equal(h.restored[0][1].text, '/goal work');
});


test('ordinary follow-up queues before first response without unlocking immediate sends or duplicate admission', async () => {
  const first = deferred(), queue = deferred();
  const h = harness('first prompt', { send: (_content, _draft, _owner, immediate) => {
    assert.equal(immediate, false);
    h.state.runningSessions.source = true;
    return h.sent.length === 1 ? first.promise : queue.promise;
  } });
  const initial = h.submit();
  assert.equal(h.sent.length, 1);
  h.editor.text = 'queued follow-up';
  const queued = h.submit();
  try {
    assert.equal(h.sent.length, 2, 'ordinary follow-up must not wait for first response');
    assert.equal(h.sent[1][0], 'queued follow-up');
    assert.equal(h.editor.text, '');
    h.editor.text = 'new typing';
    await h.submit();
    assert.equal(h.sent.length, 2, 'queue admission is still guarded');
    first.resolve(true); await initial;
    await h.submit();
    assert.equal(h.sent.length, 2, 'settling first send must not unlock pending queue admission');
    queue.resolve(true); await queued;
    assert.equal(h.editor.text, 'new typing');
    await h.submit();
    assert.equal(h.sent.length, 3);
  } finally { first.resolve(true); queue.resolve(true); await Promise.all([initial, queued]); }
});

test('rejected follow-up admission restores its draft while first response is pending', async () => {
  const first = deferred();
  const h = harness('first', { send: () => {
    h.state.runningSessions.source = true;
    return h.sent.length === 1 ? first.promise : Promise.resolve(false);
  } });
  const initial = h.submit();
  try {
    h.editor.text = 'retry me';
    await h.submit();
    assert.equal(h.sent.length, 2);
    assert.equal(h.editor.text, 'retry me');
    assert.equal(h.restored.at(-1)[1].text, 'retry me');
  } finally { first.resolve(true); await initial; }
});

for (const mode of [true, 'immediate']) {
  test(`connecting first prompt does not block ${mode} follow-up`, async () => {
    const gate = deferred();
    let steers = 0;
    const h = harness('first', {
      send: (text) => text === 'first' ? gate.promise : true,
      steer: async () => { steers++; return true; },
    });
    const first = h.submit();
    try {
      h.state.runningSessions.source = true;
      h.editor.text = 'follow-up';
      await h.submit(mode);
      assert.equal(mode === true ? steers : h.sent.length - 1, 1);
    } finally { gate.resolve(true); await first; }
  });
}

test('pending composer admission belongs to its session, not the mounted composer', async () => {
  const gate = deferred();
  const h = harness('first', { send: (text) => text === 'first' ? gate.promise : true });
  const first = h.submit();
  try {
    h.state.activeSessionId = 'other';
    h.editor.text = 'other session';
    await h.submit();
    assert.equal(h.sent.length, 2);
  } finally { gate.resolve(true); await first; }
});

test('pending queue does not block independent steering and cannot unlock a second queue', async () => {
  const gate = deferred(); let steers = 0;
  const h = harness('queued', { state: { runningSessions: { source: true } },
    send: () => gate.promise, steer: async () => { steers++; return true; } });
  const queued = h.submit();
  try {
    h.editor.text = 'guide'; await h.submit(true);
    assert.equal(steers, 1);
    h.editor.text = 'duplicate'; await h.submit();
    assert.equal(h.sent.length, 1);
  } finally { gate.resolve(true); await queued; }
});
