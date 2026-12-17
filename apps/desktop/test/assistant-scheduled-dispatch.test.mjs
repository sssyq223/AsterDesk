import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { MISSED_SCHEDULE_GRACE_MS } = await import('../electron/main/services/assistant-tasks.ts');
const { assistantWorkLink } = await import('@asterdesk/chat-ui/assistant-work');
const { createReminderDeliveryHandler } = await import('../src/lib/assistant-reminder-delivery.ts');
const require = createRequire(import.meta.url);
const { createActions } = require('../../../plugins/session-orchestrator-local/actions.js');

async function makeControllerFixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || process.env.TEMP || '/tmp', 'assistant-sched-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let time = Date.parse('2026-12-18T00:00:00+08:00');
  let seq = 0;
  const receipts = new Map();
  const grants = new Map();
  const messages = new Map();
  const sessions = [];
  const appendedMessages = [];
  const deliveredMessages = [];
  const grantRequests = [];
  const dispatchRequests = [];
  const identities = new Set();

  const host = {
    async call(method, input) {
      if (method === 'session.assistant.is') return { isAssistant: identities.has(input.sessionId) };
      if (method === 'session.assistant.register') { identities.add(input.sessionId); return { registered: true }; }
      if (method === 'projects.list') return { projects: [{ path: dir }] };
      if (method === 'session.create') {
        const session = { id: 'assistant', projectPath: dir, permissionMode: 'accept-edits' };
        sessions.push(session);
        return { session };
      }
      if (method === 'session.get') return { session: sessions.find(s => s.id === input.id) };
      if (method === 'session.list') return { sessions };
      if (method === 'session.appendMessage') {
        if (!appendedMessages.some(m => m.message.id === input.message.id)) appendedMessages.push(input);
        return { ok: true };
      }
      if (method === 'session.collaboration.result' || method === 'session.collaboration.message') {
        return { message: messages.get(input.messageId) };
      }
      if (method === 'session.collaboration.taskGrant.ownsReceipt') {
        return {
          owned: [...receipts].some(
            ([key, row]) => key.startsWith(input.grantId + ':') && (!input.idempotencyKey || key === input.idempotencyKey) && row.messageId === input.messageId,
          ),
        };
      }
      if (method === 'session.collaboration.status') return { status: 'idle' };
      throw Error(`unexpected host method: ${method}`);
    },
  };

  const deps = {
    dataDir: dir,
    host: () => host,
    available: () => true,
    now: () => time,
    reminderDelivered: (sessionId, message) => deliveredMessages.push({ sessionId, message }),
    changed() {},
    log() {},
    collaboration: {
      async drain() {},
      async settle() {},
      async resolveDesktopTaskModel(_source, requestedModel, requestedThinking) {
        if (requestedModel === 'deepseek') {
          return { modelKey: 'cn/deepseek-reasoner', ...(requestedThinking ? { thinkingLevel: requestedThinking } : {}) };
        }
        return { ...(requestedModel ? { modelKey: requestedModel } : {}), ...(requestedThinking ? { thinkingLevel: requestedThinking } : {}) };
      },
      async createDesktopTaskGrant(source, data) {
        grantRequests.push(data);
        const [providerId, modelId] = (data.modelKey || 'cn/deepseek-reasoner').split('/');
        const grant = {
          id: data.taskId,
          taskId: data.taskId,
          sourceSessionId: source,
          projectPath: data.projectPath || dir,
          permissionCeiling: 'accept-edits',
          providerId,
          modelId,
          ...(data.thinkingLevel ? { thinkingLevel: data.thinkingLevel } : {}),
          expiresAt: data.expiresAt,
          pluginId: 'asterdesk.desktop-assistant',
        };
        grants.set(data.taskId, grant);
        return grant;
      },
      async dispatchTaskGrant(grantId, input) {
        dispatchRequests.push({ grantId, input });
        if (!receipts.has(input.idempotencyKey)) {
          seq++;
          const receipt = { sessionId: input.sessionId || `worker-${seq}`, messageId: `msg-${seq}` };
          receipts.set(input.idempotencyKey, receipt);
          messages.set(receipt.messageId, {
            id: receipt.messageId,
            sourceSessionId: grants.get(grantId).sourceSessionId,
            targetSessionId: receipt.sessionId,
            pluginId: 'asterdesk.desktop-assistant',
            kind: 'task',
            status: 'running',
            turnId: `turn-${seq}`,
          });
        }
        return receipts.get(input.idempotencyKey);
      },
      async cancelDesktopTask() {},
    },
  };

  let controller = createAssistantController(deps);
  await controller.open(dir);
  return {
    dir,
    grants,
    grantRequests,
    dispatchRequests,
    messages,
    receipts,
    appendedMessages,
    deliveredMessages,
    get controller() { return controller; },
    restart() { controller = createAssistantController(deps); },
    setTime(ms) { time = ms; },
    advance(ms) { time += ms; },
  };
}

test('scheduled dispatch books directly without confirmation, freezes startAt/model/thinkingLevel, dispatches within 30m grace, and reports completion to chat', async t => {
  const f = await makeControllerFixture(t);
  const startAtIso = '2026-12-18T02:30:00+08:00';
  const startAtMs = Date.parse(startAtIso);

  const booked = await f.controller.proposeTask('assistant', 'call-sched-1', {
    projectPath: f.dir,
    title: '合并分支并解决冲突',
    objective: '合并 main 分支并解决冲突，确保测试通过',
    acceptance: '冲突已解决且测试全绿',
    startAt: startAtIso,
    model: 'deepseek',
    thinkingLevel: 'high',
  });
  assert.equal(booked.status, 'scheduled');
  assert.equal(booked.modelKey, 'cn/deepseek-reasoner');
  assert.equal(booked.thinkingLevel, 'high');
  assert.equal(booked.permissionCeiling, 'accept-edits');
  assert.match(booked.now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  assert.match(booked.scheduledFor, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);
  const clk = await f.controller.reminder('assistant', 'clk-1', { action: 'clock' });
  assert.match(clk.now, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/);

  // Idempotent replay with the same toolCallId returns the same booking without duplicating grants.
  const replayed = await f.controller.proposeTask('assistant', 'call-sched-1', {
    projectPath: f.dir,
    title: '合并分支并解决冲突',
    objective: '合并 main 分支并解决冲突，确保测试通过',
    acceptance: '冲突已解决且测试全绿',
    startAt: startAtIso,
    model: 'deepseek',
    thinkingLevel: 'high',
  });
  assert.equal(replayed.status, 'scheduled');
  assert.equal(replayed.taskId, booked.taskId);

  const snap0 = await f.controller.snapshot();
  assert.equal(snap0.proposals.length, 0);
  assert.equal(snap0.tasks.length, 1);
  assert.equal(snap0.tasks[0].startAt, startAtMs);

  assert.equal(f.grantRequests.length, 1);
  assert.equal(f.grantRequests[0].modelKey, 'cn/deepseek-reasoner');
  assert.equal(f.grantRequests[0].thinkingLevel, 'high');
  assert.equal(f.grantRequests[0].expiresAt, startAtMs + 86_400_000);

  // Before 02:30: stays scheduled, zero dispatches.
  f.setTime(startAtMs - 60_000);
  await f.controller.tick();
  let task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'scheduled');
  assert.equal(f.receipts.size, 0);

  // At 02:45 (15m overdue, inside 30m grace): auto-catches up and dispatches with notifyOnCompletion!
  f.setTime(startAtMs + 15 * 60_000);
  await f.controller.tick(); // scheduled -> pending -> selecting -> dispatching
  await f.controller.tick(); // dispatching -> running + live work pill only (no canned start text)
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'running');
  assert.equal(task.modelKey, 'cn/deepseek-reasoner');
  assert.equal(task.thinkingLevel, 'high');
  assert.equal(task.permissionCeiling, 'accept-edits');
  assert.equal(f.receipts.size, 1);
  assert.equal(f.dispatchRequests[0].input.notifyOnCompletion, true);
  assert.equal(f.appendedMessages.length, 1);
  const pillLink = assistantWorkLink(f.appendedMessages[0].message);
  assert.ok(pillLink);
  assert.equal(pillLink.sessionId, task.receipt.sessionId);
  assert.equal(pillLink.messageId, task.receipt.messageId);
  assert.equal(pillLink.title, '合并分支并解决冲突');
  assert.equal(pillLink.keepCompleted, true);

  // Live renderer delivery handler accepts the tool pill silently (no canned text toast).
  let liveState = { activeSessionId: 'assistant', messages: [] };
  const toasts = [];
  const receive = createReminderDeliveryHandler({
    update: updater => { liveState = updater(liveState); },
    notify: text => toasts.push(text),
  });
  for (const item of f.deliveredMessages) receive(item);
  assert.equal(liveState.messages.length, 1);
  assert.equal(toasts.length, 0);

  // Worker completes -> auto-completes directly and appends persistent completed work pill
  // (Host notifyOnCompletion callback wakes the assistant model to summarize naturally in persona).
  const workMsg = f.messages.get(task.receipt.messageId);
  workMsg.status = 'completed';
  workMsg.result = '已合并分支，2 处冲突已解决，所有测试通过。';
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'completed');
  assert.equal(f.appendedMessages.length, 2);
  const completedPill = assistantWorkLink(f.appendedMessages[1].message);
  assert.ok(completedPill);
  assert.equal(completedPill.sessionId, task.receipt.sessionId);
  assert.equal(completedPill.messageId, task.receipt.messageId);
  assert.equal(completedPill.keepCompleted, true);

  for (const item of f.deliveredMessages.slice(1)) receive(item);
  assert.equal(liveState.messages.length, 2);
  assert.equal(toasts.length, 0);

  // Another tick does not duplicate the pill.
  await f.controller.tick();
  assert.equal(f.appendedMessages.length, 2);
});

test('scheduled task missed by > 30 minutes pauses for confirmation, notifies chat, and supports reschedule + run_now', async t => {
  const f = await makeControllerFixture(t);
  const startAtMs = Date.parse('2026-12-18T02:30:00+08:00');
  await f.controller.create({
    requestId: 'sched-missed-1',
    sourceSessionId: 'assistant',
    projectPath: f.dir,
    title: '夜间回归测试',
    objective: '运行完整回归',
    acceptance: '回归通过',
    startAt: startAtMs,
    modelKey: 'cn/deepseek-reasoner',
    thinkingLevel: 'medium',
    sessionId: null,
    independentReview: false,
  });

  // PC wakes up 2 hours late (> 30m grace): must NOT auto-dispatch!
  f.setTime(startAtMs + MISSED_SCHEDULE_GRACE_MS + 90 * 60_000);
  await f.controller.tick();
  let task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'needs_confirmation');
  assert.equal(task.resumeState, 'pending');
  assert.equal(f.receipts.size, 0);
  assert.equal(f.appendedMessages.length, 1);
  assert.match(f.appendedMessages[0].message.content, /错过了超过 30 分钟/);

  // User reschedules to 1 hour later -> returns to scheduled.
  const nextStart = startAtMs + 4 * 60 * 60_000;
  await f.controller.control({ id: 'sched-missed-1', action: 'reschedule', startAt: nextStart });
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'scheduled');
  assert.equal(task.startAt, nextStart);
  assert.equal(f.receipts.size, 0);

  // User decides to run immediately via run_now -> dispatches.
  await f.controller.control({ id: 'sched-missed-1', action: 'run_now' });
  await f.controller.tick();
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'running');
  assert.equal(f.receipts.size, 1);
});

test('SessionTask plugin spawn validates and forwards thinkingLevel', async () => {
  const calls = [];
  const runtime = {
    store: { accepted: () => undefined },
    assertActive: () => {},
    ensureOperation: async () => {},
    models: async () => [
      {
        key: 'deepseek/deepseek-reasoner',
        providerId: 'deepseek',
        providerName: 'DeepSeek',
        modelId: 'deepseek-reasoner',
        label: 'deepseek-reasoner (DeepSeek)',
        availableForSubagents: true,
        isDefault: false,
        supportsReasoning: true,
        thinkingLevels: ['off', 'medium', 'high'],
      },
    ],
    call: async (action, payload) => {
      calls.push({ action, payload });
      return { sessionId: 'w1', messageId: 'm1', status: 'queued' };
    },
    remember: async () => undefined,
  };
  const actions = createActions(runtime);
  const ctx = { sessionId: 'assistant', signal: new AbortController().signal };

  // Valid model + supported thinkingLevel succeeds and forwards both.
  const ok = await actions.execute({
    action: 'spawn',
    task: 'Audit merge conflict',
    model: 'deepseek',
    thinkingLevel: 'high',
  }, ctx);
  assert.equal(ok.thinkingLevel, 'high');
  assert.equal(calls[0].payload.thinkingLevel, 'high');
  assert.equal(calls[0].payload.modelKey, 'deepseek/deepseek-reasoner');

  // Unsupported thinkingLevel for that model is rejected cleanly.
  await assert.rejects(
    actions.execute({
      action: 'spawn',
      task: 'Audit merge conflict',
      model: 'deepseek',
      thinkingLevel: 'xhigh',
    }, ctx),
    /does not support thinkingLevel/,
  );
});

test('assistant work pill height matches asktool decision receipt height (40px)', async () => {
  const workCss = await readFile(new URL('../src/components/assistant-work-links.css', import.meta.url), 'utf8');
  const chatCss = await readFile(new URL('../../../packages/chat-ui/src/messages.css', import.meta.url), 'utf8');
  assert.match(chatCss, /\.asktool-decision-trigger[\s\S]*?min-height:\s*40px;\s*padding:\s*9px 14px;/);
  assert.match(workCss, /\.assistant-work-link\s*\{[^}]*padding:\s*9px 14px;[^}]*min-height:\s*40px;/);
  assert.match(workCss, /\.assistant-work-pill\s*\{[^}]*border-radius:\s*var\(--radius-2xl\)/);
});

test('scheduled task fails fast with clear chat notice when dispatch hits PERMISSION_DENIED after permission change', async t => {
  const f = await makeControllerFixture(t);
  const startAtMs = Date.parse('2026-12-18T02:30:00+08:00');
  await f.controller.create({
    requestId: 'sched-perm-1',
    sourceSessionId: 'assistant',
    projectPath: f.dir,
    title: '权限变更后的定时派工',
    objective: '检查 git log',
    acceptance: '输出最近 3 条提交',
    startAt: startAtMs,
    modelKey: 'cn/deepseek-reasoner',
    thinkingLevel: 'high',
    sessionId: null,
    independentReview: false,
  });

  // Simulate Host rejecting dispatch because assistant permission was upgraded after task confirmation.
  const origDispatch = f.controller;
  assert.ok(origDispatch);
  // Override dispatchTaskGrant via a fresh fixture where dispatch throws PERMISSION_DENIED.
  const { AssistantTasks, FileTaskStore } = await import('../electron/main/services/assistant-tasks.ts');
  const notices = [];
  let now = Date.parse('2026-12-18T02:30:00+08:00');
  const tasks = new AssistantTasks(new FileTaskStore(join(f.dir, 'perm-tasks.json')), {
    now: () => now,
    candidates: async () => [],
    dispatch: async () => {
      throw new Error("PERMISSION_DENIED: target permission mode exceeds the sending session's authorization");
    },
    outcome: async () => ({ status: 'pending' }),
    report: async () => {},
    notifyChat: async notice => { notices.push(notice); },
    cancel: async () => {},
  });
  await tasks.create({
    sourceSessionId: 'assistant',
    projectPath: f.dir,
    title: '权限变更后的定时派工',
    objective: '检查 git log',
    acceptance: '输出最近 3 条提交',
    independentReview: false,
    initialSessionId: null,
    startAt: now,
  }, 'perm-fast-fail');

  await tasks.tick(); // scheduled -> pending -> selecting -> dispatching
  await tasks.tick(); // dispatching -> immediate needs_confirmation + chat notice (no 3-retry stall!)
  const row = (await tasks.list('assistant'))[0];
  assert.equal(row.state, 'needs_confirmation');
  assert.equal(row.transportFailures, 0);
  assert.equal(row.resumeState, 'dispatching');
  assert.match(row.reason, /助手权限已在确认后调整/);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'needs_attention');
  assert.match(notices[0].task.reason, /助手权限已在确认后调整/);
});
