import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire, register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const require = createRequire(import.meta.url);
const ts = require('typescript');
const shared = await import('@asterdesk/shared');
const asks = await import('../src/lib/pending-asks.ts');
const pluginPageRouting = await import('../src/lib/plugin-page-routing.ts');
const turnContext = await import('../src/lib/latest-turn-context.ts');
const permissions = await import('../src/lib/pending-permissions.ts');
const { createAskDraftStore } = await import('../src/stores/ask-draft-store.ts');
const { createEventsSlice } = await import('../src/stores/slices/events-slice.ts');

// Exercise production Composer, AskToolCard, QuestionCard and interaction reducer;
// only unrelated composer hooks/children and the IPC transport are replaced.
function load(path, mocks) {
  const source = readFileSync(new URL(path, import.meta.url), 'utf8');
  const exports = {};
  const code = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2023,
  } }).outputText;
  new Function('require', 'exports', code)(id => {
    assert.ok(id in mocks, `Unmocked import: ${id}`);
    return mocks[id];
  }, exports);
  return exports;
}
function nodes(node) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return [node, ...nodes(node.props?.children)];
}
const noop = () => {};
function harness(activeSessionId = 'assistant') {
  let state = {
    activeSessionId, sessions: [{ id: 'assistant', mode: 'agent' }, { id: 'worker', mode: 'agent' }],
    messages: [], providers: [], providerModels: {}, openProjects: [], settings: {},
    planningStates: {}, agentStatuses: {}, sessionCompactions: {}, sessionHistory: {},
    queuePaused: {}, planCheckpoints: {}, queuedPrompts: {}, pendingAsks: {}, pendingPermissions: {},
    runningSessions: {}, sessionOutcomes: {}, latestTurnResults: {}, isRunning: true,
  };
  const sent = [];
  const get = () => state;
  const listeners = new Set();
  const set = update => { state = { ...state, ...(typeof update === 'function' ? update(state) : update) }; for (const listener of listeners) listener(); };
  const useAppStore = Object.assign(selector => selector(state), { getState: get, subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); } });
  const interaction = load('../src/stores/slices/interaction-slice.ts', {
    i18next: { t: key => key }, '../../lib/api': { api: { resolveAskTool: async resolution => { sent.push(resolution); } } },
    '../../lib/plugin-page-routing': pluginPageRouting,
    '../../lib/pending-asks': asks, '../../lib/pending-permissions': {},
  }).createInteractionSlice({ get, set, runtime: {}, interactionRuntime: {} });
  set(interaction);
  const events = createEventsSlice({ get, set, notifyInteractivePrompt: noop,
    runtime: { submittedComposerDrafts: new Map(), liveSessionTranscripts: new Set(), cacheBackgroundTranscriptEvent: noop, getToolStart: noop, removeToolStart: noop },
    withoutRecordKey: (record, key) => { const next = { ...record }; delete next[key]; return next; },
    flushPendingSessionConfiguration: async () => {}, triggerAutoTitleSummarization: async () => {},
  });
  const hookStates = new Map();
  let hooks, cursor;
  const element = (type, props) => {
    if (typeof type !== 'function') return { type, props };
    const previous = [hooks, cursor];
    if (!hookStates.has(type)) hookStates.set(type, []);
    hooks = hookStates.get(type); cursor = 0;
    try { return type(props); } finally { [hooks, cursor] = previous; }
  };
  const react = {
    useId: () => 'fixture-title',
    useEffect: noop, useLayoutEffect: noop, useMemo: fn => fn(), useRef: value => ({ current: value }),
    useState: initial => {
      const values = hooks, index = cursor++;
      if (!(index in values)) values[index] = typeof initial === 'function' ? initial() : initial;
      return [values[index], update => { values[index] = typeof update === 'function' ? update(values[index]) : update; }];
    },
    createElement: (type, props, ...children) => element(type, { ...props, children }),
  };
  const mocks = {
    react, 'react/jsx-runtime': { jsx: element, jsxs: element }, '@asterdesk/shared': shared,
    'react-i18next': { useTranslation: () => ({ t: key => key }) },
    '../stores/app-store': { useAppStore },
    '../stores/ask-draft-store': { createAskDraftStore },
    zustand: { useStore: (store, selector) => selector(store.getState()) },
  };
  const { SharedChatView } = load('../../../packages/chat-ui/src/shared-chat-view.tsx', mocks);
  const { QuestionCard } = load('../../../packages/chat-ui/src/question-card.tsx', {
    ...mocks, './button.js': { Button: 'button' }, './shared-chat-view.js': { SharedChatView },
  });
  const { AskToolCard } = load('../src/components/AskToolCard.tsx', { ...mocks, '@asterdesk/chat-ui/transcript': { QuestionCard } });
  const { NativeSessionNotice } = load('../src/features/chat/composer/NativeSessionNotice.tsx', mocks);
  const composerMocks = {
    '../features/experts/useSessionExpert': { useSessionExpert: () => ({ pending: false }) },
    '../lib/task-slot': { activeTaskExecution: () => null },
    ...mocks, './AskToolCard': { AskToolCard }, '../lib/pending-asks': asks, '../lib/pending-permissions': permissions,
    '../features/chat/composer/NativeSessionNotice': { NativeSessionNotice },
    '../features/chat/composer/model': {
      PLACEHOLDER_KEYS: { docked: ['placeholder'] }, isPermissionMode: () => false,
      isThinkingLevel: () => false, thinkingLevelForProvider: () => 'off', thinkingProviderForModel: noop,
    },
    '../features/chat/composer/editor': {},
    '../features/chat/composer/hooks/useComposerDraft': { useComposerDraft: () => ({ value: '', activeFileReferences: [], placeholderIndex: 0, ref: { current: null } }) },
    '../features/chat/composer/hooks/useComposerAttachments': { useComposerAttachments: () => ({}) },
    '../features/chat/composer/hooks/useComposerSubmit': { useComposerSubmit: () => ({}) },
    '../features/chat/composer/hooks/useComposerModelMenu': { useComposerModelMenu: () => ({}) },
    '../hooks/use-composer-autocomplete': { useComposerAutocomplete: () => ({}) },
    '../hooks/useContextUsageSnapshot': { useContextUsageSnapshot: noop },
    '../lib/context-usage': { resolveContextWindow: noop },
    '../lib/latest-turn-context': turnContext,
    '../lib/project-branch': { resolveProjectBranch: noop },
    '../lib/recent-projects': { loadRecentProjects: () => [] },
    '../lib/work-panel-tabs': {}, '../lib/plan-mode-state': { isActivePlanExecution: () => false },
    '../lib/composer-dock-height': { publishComposerDockHeight: noop },
    '../lib/composer-models': { thinkingLevelDisplayName: noop },
    '../lib/session-thinking': { resolveComposerThinkingProvider: noop, providerThinkingLevels: () => [] },
    '../lib/assistant-presentation': { useAssistantPresentation: () => state.activeSessionId === 'assistant' },
    '../lib/assistant-drop-bridge': { subscribeAssistantDropItems: () => noop },
    '../lib/assistant-reply-quote': { clearAssistantReplyQuote: noop, getAssistantReplyQuote: () => undefined },
  };
  for (const name of ['ComposerAutocomplete', 'PlanApprovalBar', 'GoalStatusBar', 'PlanTaskStatusBar']) composerMocks[`./${name}`] = { [name]: name };
  /* The progress row lives in the task-progress feature and owns its own store
     wiring; this harness only asserts how Composer composes its slot. */
  composerMocks['../features/chat/task-progress/ComposerProgressRow'] = { ComposerProgressRow: 'ComposerProgressRow' };
  composerMocks['../features/chat/composer/AssistantReplyQuoteBanner'] = { AssistantReplyQuoteBanner: 'AssistantReplyQuoteBanner' };
  for (const name of ['ComposerImageAttachments', 'ComposerInput', 'ComposerToolbar', 'ComposerStatus', 'ComposerChangesSummary']) {
    composerMocks[`../features/chat/composer/${name}`] = { [name]: name };
  }
  const { Composer } = load('../src/components/Composer.tsx', composerMocks);
  return { get, set, sent, render: (props = {}) => element(Composer, props), emit: (event, sessionId = 'assistant') => events.handleAgentEvent({ sessionId, turnId: 'turn', ts: 1, event }) };
}
const request = {
  requestId: 'choice', sessionId: 'assistant', toolCallId: 'ask-call',
  questions: [{ question: 'Choose a plan', options: ['Plan A', 'Plan B'], optionDetails: [{
    option: 'Plan A', description: 'Verified candidate', sourceUrl: 'https://example.com/a',
    imageUrl: 'https://example.com/a.png', facts: [{ label: 'Cost', value: 'Unknown' }],
  }] }],
};

test('assistant event renders rich pending card in real Composer and resolves preference through the interaction slice', async () => {
  const h = harness();
  h.emit({ type: 'asktool_request', request });
  const collapsed = h.render({ assistantPresentation: true });
  assert.ok(nodes(collapsed).some(n => n.props?.className?.includes('assistant-simple-composer')));
  assert.ok(nodes(collapsed).some(n => n.props?.className?.includes('asktool-card')));
  assert.equal(nodes(collapsed).filter(n => n.type === 'dialog').length, 0, 'rich UI opens only on intent');
  assert.equal(nodes(collapsed).filter(n => n.type === 'img').length, 0, 'collapsed stacks never fetch images');
  assert.equal(nodes(collapsed).filter(n => n.props?.role === 'radio').length, 0);
  nodes(collapsed).find(n => n.props?.className === 'asktool-stack-front').props.onClick();
  const tree = h.render();
  assert.ok(nodes(tree).some(n => n.type === 'p' && n.props.children === 'Verified candidate'));
  assert.ok(nodes(tree).some(n => n.type === 'dd' && n.props.children === 'Unknown'));
  assert.equal(nodes(tree).find(n => n.type === 'a').props.href, 'https://example.com/a');
  const image = nodes(tree).find(n => n.type === 'img');
  assert.equal(image.props.src, 'https://example.com/a.png', 'explicit opening automatically displays the current image');
  assert.equal(image.props.referrerPolicy, 'no-referrer');
  assert.ok(!nodes(tree).some(n => n.props?.children === 'askTool.loadImage'));
  assert.equal(nodes(tree).find(n => n.props?.role === 'radio').props['aria-checked'], false);
  assert.deepEqual(h.sent, []);
  nodes(tree).find(n => n.props?.role === 'radio').props.onClick();
  nodes(h.render()).find(n => n.props?.variant === 'primary').props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.sent, [{ requestId: 'choice', sessionId: 'assistant', answers: [['Plan A']] }]);
  assert.equal(asks.headAsk(h.get().pendingAsks, 'assistant'), undefined);
  assert.ok(!nodes(h.render()).some(n => n.props?.className?.includes('asktool-card')));
});

test('background assistant requests stay session-scoped and tool completion removes the pending card', () => {
  const h = harness('worker');
  h.emit({ type: 'asktool_request', request });
  h.emit({ type: 'asktool_request', request });
  assert.equal(h.get().activeSessionId, 'worker');
  assert.equal(h.get().pendingAsks.assistant.length, 1);
  assert.ok(!nodes(h.render()).some(n => n.props?.className?.includes('asktool-card')));
  h.set({ activeSessionId: 'assistant' });
  assert.ok(nodes(h.render()).some(n => n.props?.className?.includes('asktool-card')));
  assert.deepEqual(asks.headAsk(h.get().pendingAsks, 'assistant').questions, request.questions);
  h.emit({ type: 'tool_end', toolCallId: 'ask-call', result: { content: [] }, isError: false });
  assert.equal(asks.headAsk(h.get().pendingAsks, 'assistant'), undefined);
  assert.equal(h.sent.length, 0);
});

for (const projectPath of [undefined, 'D:/fixture-project']) {
  test(`ordinary rich questions stay inline and resolve without a modal (project=${Boolean(projectPath)})`, async () => {
    const h = harness('worker');
    h.set({ sessions: h.get().sessions.map(session => session.id === 'worker' ? { ...session, projectPath } : session) });
    const ordinaryRequest = { ...request, sessionId: 'worker' };
    h.emit({ type: 'asktool_request', request: ordinaryRequest }, 'worker');
    const tree = nodes(h.render());
    assert.equal(tree.filter(n => n.props?.role === 'radio').length, 2);
    assert.ok(tree.some(n => n.type === 'input' && n.props?.className === 'asktool-custom-input'), 'inline card keeps the always-visible reply input');
    assert.ok(!tree.some(n => n.props?.className === 'asktool-stack-front' || n.type === 'dialog' || n.type === 'img'));
    assert.deepEqual(asks.headAsk(h.get().pendingAsks, 'worker').questions, request.questions, 'presentation does not rewrite stored metadata');
    tree.find(n => n.props?.role === 'radio').props.onClick();
    nodes(h.render()).find(n => n.props?.variant === 'primary').props.onClick();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.sent, [{ requestId: 'choice', sessionId: 'worker', answers: [['Plan A']] }]);
    assert.equal(asks.headAsk(h.get().pendingAsks, 'worker'), undefined);
  });
}

test('explicit ordinary presentation overrides assistant identity for the choice surface', () => {
  const h = harness();
  h.emit({ type: 'asktool_request', request });
  const tree = nodes(h.render({ assistantPresentation: false }));
  assert.equal(tree.filter(n => n.props?.role === 'radio').length, 2);
  assert.ok(!tree.some(n => n.props?.className === 'asktool-stack-front'));
});
