import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import { backgroundCompletionContent, isBackgroundCompletionMessage } from '@asterdesk/shared';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { queuedTurnStartingMessage, startingQueuedUserMessageId } = await import('../src/lib/queued-turn-presentation.ts');
const { reconcileUserMessageEvent } = await import('../src/lib/session-transcript.ts');
const source = readFileSync(new URL('../src/features/chat/transcript/hooks/useTranscriptScroll.ts', import.meta.url), 'utf8');
const ast = ts.createSourceFile('scroll.ts', source, ts.ScriptTarget.Latest, true);
function effectContaining(text) {
  let effect;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useLayoutEffect' && node.arguments[0].getText(ast).includes(text)) effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(effect, text);
  const compiled = ts.transpileModule('const run = ' + effect.getText(ast), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return scope => new Function('scope', 'with(scope) {' + compiled + ';return run();}')(scope);
}
const start = effectContaining('const turnStarted =');
const position = effectContaining('const position = () =>');
const user = id => ({ id, role: 'user', content: id, createdAt: '2026-10-27T09:00:00Z', status: 'complete' });

test('automatic completion wakes preserve manual reading and never place a submitted bubble', () => {
  for (const manual of [false, true]) {
    const f = fixture();
    f.scope.userReleasedFollowRef.current = manual;
    f.scope.pinnedRef.current = !manual;
    const notice = { ...user('wake'), content: backgroundCompletionContent({
      processId: 'cfaf9c3c-f640-4527-8b73-c321889ba08a', purpose: 'task', status: 'exited',
      exitCode: 0, command: 'python check.py', completedAt: '2026-11-14T01:26:11Z',
    }) };
    f.render([queuedTurnStartingMessage(notice)]);
    f.render([notice], true);
    assert.equal(f.placements, 0);
    assert.equal(f.scope.submittedTurnActiveRef.current, false);
    assert.equal(f.scope.userReleasedFollowRef.current, manual);
    assert.equal(f.scope.pinnedRef.current, !manual);
  }
});
function fixture(initialRunning = false) {
  const ref = current => ({ current });
  let placements = 0, clears = 0;
  const scope = {
    isBackgroundCompletionMessage,
    sessionId: 's1', paneVisible: true, readingWindow: false, sessionLoading: false,
    messages: [], startingQueuedUserId: undefined, presentingTurn: initialRunning,
    queuedStartupRef: ref({ sessionId: 's1', userId: undefined, messages: [], acceptingSubmission: true }), wasRunningRef: ref(initialRunning),
    submittedTurnActiveRef: ref(false), positionedSubmittedUserIdRef: ref(undefined),
    submittedTurnAnchorOffsetRef: ref(undefined), submittedMotionStartedRef: ref(false), submittedTurnReadingPositionRef: ref(false),
    pinnedRef: ref(true), userReleasedFollowRef: ref(false), followLayoutRef: ref(null),
    layoutHeldRef: ref(false), settledHistoryAnchorRef: ref(null),
    releaseDisclosureAnchor() {}, cancelFollowScroll() {}, cancelSubmittedMotion() {}, cancelBottomMotion() {}, setShowJump() {}, followScrollNow() {},
    clearSubmittedTurnRunway() { clears++; scope.submittedTurnActiveRef.current = false; },
    positionSubmittedTurn() { placements++; return true; },
    requestAnimationFrame() { assert.fail('row is already mounted'); }, cancelAnimationFrame() {},
    mountedFirstUserRef: { current: undefined },
  };
  return { scope, get placements() { return placements; }, get clears() { return clears; },
    render(messages, running = false) {
      scope.messages = messages;
      scope.startingQueuedUserId = startingQueuedUserMessageId(messages);
      scope.presentingTurn = running || scope.startingQueuedUserId !== undefined;
      start(scope); position(scope);
    },
  };
}

test('queue starts its runway before agent_start, waits without jumping, and canonical echo does not reposition', () => {
  const f = fixture();
  const pending = queuedTurnStartingMessage(user('q1'));
  f.render([pending]);
  assert.equal(f.placements, 1);
  assert.equal(f.scope.submittedTurnActiveRef.current, true);
  f.render([pending]);
  assert.equal(f.placements, 1);
  const canonical = user('q1');
  const confirmed = reconcileUserMessageEvent([pending], canonical, new Set(['q1']));
  assert.equal(startingQueuedUserMessageId(confirmed), undefined);
  assert.strictEqual(confirmed[0], canonical);
  f.render(confirmed, true);
  f.render([...confirmed, { id: 'a', role: 'assistant', content: 'answer' }], true);
  assert.equal(f.placements, 1);
  f.render(confirmed, false);
  assert.equal(f.clears, 0, 'a short answer keeps its remaining runway');
});

test('canonical echo before runtime start does not reanchor or steal manual scrolling', () => {
  const f = fixture();
  f.render([queuedTurnStartingMessage(user('q1'))]);
  f.render([user('q1')], false);
  f.scope.userReleasedFollowRef.current = true;
  f.scope.submittedTurnActiveRef.current = false;
  f.render([user('q1')], true);
  assert.equal(f.placements, 1);
  assert.equal(f.scope.userReleasedFollowRef.current, true);
  f.render([user('q1'), user('normal-next')], false);
  f.render([user('q1'), user('normal-next')], true);
  assert.equal(f.placements, 2, 'a different ordinary turn still anchors');
});

test('new queued ID anchors even when the previous running status has not cleared', () => {
  const f = fixture(true);
  f.render([queuedTurnStartingMessage(user('q1'))], true);
  assert.equal(f.placements, 1);
  f.render([user('q1'), queuedTurnStartingMessage(user('q2'))], true);
  assert.equal(f.placements, 2);
});

test('runtime acknowledgement does not steal manual scrolling after queued startup', () => {
  const f = fixture();
  f.render([queuedTurnStartingMessage(user('q1'))]);
  f.scope.userReleasedFollowRef.current = true;
  f.scope.submittedTurnActiveRef.current = false;
  f.render([user('q1')], true);
  assert.equal(f.placements, 1);
  assert.equal(f.scope.userReleasedFollowRef.current, true);
});

test('failed startup clears its runway rather than reanchoring an older user', () => {
  const f = fixture();
  f.render([user('old'), queuedTurnStartingMessage(user('q1'))]);
  f.render([user('old')]);
  assert.equal(f.clears, 1);
  assert.equal(f.placements, 1);
});

test('hidden panes, historical reading windows and session switches do not acquire a queue runway', () => {
  for (const mode of ['hidden', 'history', 'switch']) {
    const f = fixture();
    if (mode === 'hidden') f.scope.paneVisible = false;
    if (mode === 'history') f.scope.readingWindow = true;
    if (mode === 'switch') f.scope.sessionId = 's2';
    f.render([queuedTurnStartingMessage(user('q1'))]);
    f.scope.paneVisible = true; f.scope.readingWindow = false;
    f.render([queuedTurnStartingMessage(user('q1'))]);
    assert.equal(f.placements, 0, mode);
  }
});

test('ordinary send retains its start transition and inline steering never creates a queued start', () => {
  const f = fixture();
  f.render([user('normal')], true);
  assert.equal(f.placements, 1);
  const inline = { ...user('inline'), steering: true };
  f.render([user('normal'), inline], true);
  assert.equal(f.placements, 1);
  assert.equal(startingQueuedUserMessageId([inline]), undefined);
});

test('direct insertion acquires runway once before running and canonical acknowledgement', () => {
  const f = fixture();
  f.render([user('direct')]);
  assert.equal(f.placements, 1, 'the user-row commit, not agent_start, owns placement');
  f.render([user('direct')]);
  f.scope.userReleasedFollowRef.current = true;
  f.scope.submittedTurnActiveRef.current = false;
  f.render([user('direct')], true);
  assert.equal(f.placements, 1);
  assert.equal(f.scope.userReleasedFollowRef.current, true);
});

test('direct rollback clears reserve and a subsequent send gets its own anchor', () => {
  const f = fixture();
  f.render([user('failed')]);
  f.render([]);
  assert.equal(f.clears, 1);
  f.render([user('next')]);
  assert.equal(f.placements, 2);
});

test('a new direct insertion wins over the preceding turn completion edge', () => {
  const f = fixture();
  f.render([user('one')], true);
  f.render([user('one'), user('two')], false);
  assert.equal(f.placements, 2);
  f.render([user('one'), user('two')], true);
  assert.equal(f.placements, 2);
});

test('history loading, search replacement, prepends and hidden updates are not direct sends', () => {
  for (const mode of ['loading', 'search', 'hidden']) {
    const f = fixture();
    if (mode === 'loading') f.scope.sessionLoading = true;
    if (mode === 'search') f.scope.readingWindow = true;
    if (mode === 'hidden') f.scope.paneVisible = false;
    f.render([user('historical')]);
    f.scope.sessionLoading = false; f.scope.readingWindow = false; f.scope.paneVisible = true;
    f.render([user('historical')]);
    f.render([user('older'), user('historical')]);
    assert.equal(f.placements, 0, mode);
  }
});

test('acknowledgement consumes the direct startup marker without suppressing a later retry', () => {
  const f = fixture();
  f.render([user('direct')]);
  f.render([user('direct')], true);
  assert.equal(f.placements, 1);
  f.render([user('direct')], false);
  f.render([user('direct')], true);
  assert.equal(f.placements, 2, 'a separate run of the same prompt still starts normally');
});
