import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';

register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../electron/main/services/assistant-controller.ts');
const { MISSED_SCHEDULE_GRACE_MS } = await import('../electron/main/services/assistant-tasks.ts');
const { assistantWorkLink } = await import('@asterdesk/chat-ui/assistant-work');
const { createReminderDeliveryHandler, mergeReminderDelivery } = await import('../src/lib/assistant-reminder-delivery.ts');
const require = createRequire(import.meta.url);
const { createActions } = require('../../../plugins/session-orchestrator-local/actions.js');

async function makeControllerFixture(t) {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || process.env.TEMP || '/tmp', 'assistant-sched-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let time = Date.parse('2026-12-18T00:00:00+08:00');
  let seq = 0;
  const receipts = new Map();
  const receiptOwners = new Map();
  const grants = new Map();
  const messages = new Map();
  const sessions = [];
  const appendedMessages = [];
  const deliveredMessages = [];
  const grantRequests = [];
  const dispatchRequests = [];
  const sessionLookups = [];
  const cancelledGrants = [];
  const identities = new Set();
  let currentPermissionCeiling = 'accept-edits';
  const sessionStatuses = new Map();

  const host = {
    async call(method, input) {
      if (method === 'memory.assistantSessions') {
        sessionLookups.push(input);
        throw Error('Cross-project read access is disabled');
      }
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
      if (method === 'session.collaboration.taskGrant.get') {
        const grant = grants.get(input.grantId);
        return { grant: grant && { ...grant, revokedAt: cancelledGrants.includes(grant.id) ? 1 : null } };
      }
      if (method === 'session.collaboration.taskGrant.ownsReceipt') {
        return {
          owned: [...receipts].some(
            ([key, row]) => receiptOwners.get(key) === input.grantId && (!input.idempotencyKey || key === input.idempotencyKey) && row.messageId === input.messageId,
          ),
        };
      }
      if (method === 'session.collaboration.status') return { status: sessionStatuses.get(input.sessionId) ?? 'idle' };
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
        if (requestedModel === 'gpt-6.1-sol') {
          throw Error('所选模型未开启 AI 委派权限');
        }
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
          projectPath: data.allowProjectless ? '' : (data.projectPath || dir),
          permissionCeiling: currentPermissionCeiling,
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
          const grant = grants.get(grantId);
          if (!sessions.some(s => s.id === receipt.sessionId)) {
            sessions.push({
              id: receipt.sessionId,
              ...(grant.projectPath ? { projectPath: grant.projectPath } : {}),
              title: input.title || 'Worker',
            });
          }
          receipts.set(input.idempotencyKey, receipt);
          receiptOwners.set(input.idempotencyKey, grantId);
          messages.set(receipt.messageId, {
            id: receipt.messageId,
            sourceSessionId: grant.sourceSessionId,
            targetSessionId: receipt.sessionId,
            pluginId: 'asterdesk.desktop-assistant',
            kind: 'task',
            status: 'running',
            turnId: `turn-${seq}`,
          });
        }
        return receipts.get(input.idempotencyKey);
      },
      async cancelDesktopTask(grantId) {
        cancelledGrants.push(grantId);
      },
    },
  };

  let controller = createAssistantController(deps);
  await controller.open(dir);
  return {
    dir,
    sessions,
    grants,
    grantRequests,
    dispatchRequests,
    sessionLookups,
    cancelledGrants,
    identities,
    setPermissionCeiling(mode) { currentPermissionCeiling = mode; },
    setSessionStatus(id, status) { sessionStatuses.set(id, status); },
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
    publish: delivery => { liveState = mergeReminderDelivery(liveState, delivery); },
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

test('projectless daily scheduled dispatch books without projectPath while non-scheduled proposals still require projectPath', async t => {
  const f = await makeControllerFixture(t);
  const startAtIso = '2026-12-18T08:30:00+08:00';
  const startAtMs = Date.parse(startAtIso);

  // Non-scheduled proposal without projectPath must still fail closed.
  await assert.rejects(
    f.controller.proposeTask('assistant', 'call-no-proj-unsched', {
      title: '无目录普通提案',
      objective: '做点事',
      acceptance: '完成',
    }),
    /项目目录/,
  );

  // Scheduled task without projectPath books directly with allowProjectless: true.
  const booked = await f.controller.proposeTask('assistant', 'call-daily-brief', {
    title: '早间 AI 简报',
    objective: '检索昨晚重要 AI 动态并整理成 5 条要点',
    acceptance: '附来源链接与一句话结论',
    startAt: startAtIso,
    model: 'deepseek',
    thinkingLevel: 'high',
  });
  assert.equal(booked.status, 'scheduled');
  assert.equal(booked.projectless, true);
  assert.equal(f.grantRequests.length, 1);
  assert.equal(f.grantRequests[0].projectPath, undefined);
  assert.equal(f.grantRequests[0].allowProjectless, true);

  let task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'scheduled');
  assert.equal(task.projectPath, undefined);

  // When due, dispatches and completes cleanly.
  f.setTime(startAtMs);
  await f.controller.tick();
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'running');
  assert.equal(f.dispatchRequests.length, 1);
  assert.equal(f.dispatchRequests[0].input.notifyOnCompletion, true);

  const msg = f.messages.get(task.receipt.messageId);
  f.messages.set(msg.id, { ...msg, status: 'completed', result: '今日 5 条 AI 动态已汇总' });
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'completed');
  assert.equal(task.summary, '今日 5 条 AI 动态已汇总');
});

test('a future grant generation cannot settle the current run', async t => {
  const f = await makeControllerFixture(t);
  const startAt = '2026-12-18T09:00:00+08:00';
  await f.controller.proposeTask('assistant', 'wrong-generation', {
    title: 'Daily review', objective: 'Review changes', acceptance: 'Report findings',
    startAt, recurrence: { frequency: 'daily' },
  });
  f.setTime(Date.parse(startAt));
  await f.controller.tick(); await f.controller.tick();
  const [task] = (await f.controller.snapshot()).tasks;
  const message = f.messages.get(task.receipt.messageId);
  f.messages.set(message.id, { ...message, status: 'completed', result: 'Unverified result' });
  const path = join(f.dir, 'assistant', 'controller.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  saved.registrations[0].grant.taskId = task.id + ':occ:1';
  await writeFile(path, JSON.stringify(saved));
  f.restart();
  await f.controller.tick();
  const [after] = (await f.controller.snapshot()).tasks;
  assert.deepEqual(after.receipt, task.receipt);
  assert.equal(after.summary, undefined);
  assert.equal(after.occurrence ?? 0, 0);
});

test('recurring dispatch keeps each incomplete receipt and only re-arms on its own result', async t => {
  const f = await makeControllerFixture(t);
  const startAt = '2026-12-18T09:00:00+08:00';
  await f.controller.proposeTask('assistant', 'no-summary', {
    title: 'Daily review', objective: 'Review changes', acceptance: 'Report findings',
    startAt, recurrence: { frequency: 'daily' },
  });
  const current = async () => (await f.controller.snapshot()).tasks[0];
  const notices = kind => f.appendedMessages.filter(m => m.message.id.includes(':' + kind + ':'));
  for (const occurrence of [0, 1]) {
    f.setTime((await current()).startAt);
    await f.controller.tick(); await f.controller.tick();
    const { receipt } = await current();
    const msg = f.messages.get(receipt.messageId);
    if (occurrence) {
      const running = await current();
      assert.equal(running.summary, undefined);
      // Before the fix a running occurrence still carried its predecessor's result.
      const file = join(f.dir, 'assistant', 'tasks.json');
      const ledger = JSON.parse(await readFile(file, 'utf8'));
      ledger.tasks[0].summary = 'Result 0';
      const prior = JSON.stringify(ledger);
      await writeFile(file, prior);
      f.restart();
      const restored = await current();
      assert.equal(restored.summary, undefined, 'first snapshot must not show a previous result');
      assert.deepEqual(JSON.parse(JSON.stringify(restored)), JSON.parse(JSON.stringify(running)));
      assert.equal(await readFile(file, 'utf8'), prior, 'reading must not rewrite the ledger');
    }
    f.messages.set(msg.id, { ...msg, status: 'completed', result: occurrence ? '   ' : undefined });
    await f.controller.tick();
    const pending = await current();
    assert.equal(pending.state, 'needs_confirmation');
    assert.equal(pending.occurrence, occurrence);
    assert.equal(pending.summary, undefined, 'previous results cannot describe the pending occurrence');
    assert.deepEqual(pending.receipt, receipt);
    f.restart(); await f.controller.tick();
    assert.equal((await current()).revision, pending.revision);
    assert.equal(f.dispatchRequests.length, occurrence + 1);
    assert.equal(notices('attention').length, occurrence + 1);
    assert.equal(notices('completed').length, occurrence);
    f.messages.set(msg.id, { ...msg, status: 'completed', result: 'Result ' + occurrence });
    await f.controller.tick();
    const next = await current();
    assert.equal(next.state, 'scheduled');
    assert.equal(next.occurrence, occurrence + 1);
    assert.equal(next.summary, 'Result ' + occurrence);
    assert.equal(next.receipt, undefined);
    assert.equal(notices('completed').length, occurrence + 1);
  }
});

test('recurring scheduled dispatch re-arms across occurrences, renews expired grants without escalating permissions, and cancels cleanly', async t => {
  const f = await makeControllerFixture(t);
  // 2026-12-18 is Friday. Schedule Mon/Wed/Fri at 09:00 (+08:00), no projectPath.
  const firstStartIso = '2026-12-18T09:00:00+08:00';
  const firstStartMs = Date.parse(firstStartIso);
  const recurrence = { frequency: 'weekly', weekdays: [1, 3, 5] };

  // Recurrence without startAt must be rejected.
  await assert.rejects(
    f.controller.proposeTask('assistant', 'call-bad-rec', {
      title: '缺时间周期任务',
      objective: '测试',
      acceptance: '测试',
      recurrence,
    }),
    /startAt/,
  );

  const booked = await f.controller.proposeTask('assistant', 'call-rec-1', {
    title: '每周一三五行业晨报',
    objective: '整理最新技术动态',
    acceptance: '给出 3 条要点和链接',
    startAt: firstStartIso,
    recurrence,
  });
  assert.equal(booked.status, 'scheduled');
  assert.deepEqual(booked.recurrence, recurrence);

  // Occurrence 0 triggers on Friday 2026-12-18 09:00.
  f.setTime(firstStartMs);
  await f.controller.tick();
  await f.controller.tick();
  let task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'running');
  assert.equal(task.occurrence, 0);
  const firstKey = f.dispatchRequests[0].input.idempotencyKey;
  const firstSessionId = task.receipt.sessionId;
  assert.equal(f.dispatchRequests[0].input.sessionId, undefined);

  // Complete occurrence 0 -> automatically re-arms to Monday 2026-12-21 09:00 with occurrence = 1!
  const msg0 = f.messages.get(task.receipt.messageId);
  f.messages.set(msg0.id, { ...msg0, status: 'completed', result: '周五晨报已完成' });
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'scheduled');
  assert.equal(task.occurrence, 1);
  assert.equal(task.workSessionId, firstSessionId);
  assert.equal(task.startAt, Date.parse('2026-12-21T09:00:00+08:00'));
  assert.equal(task.receipt, undefined);
  assert.equal(task.selectedSessionId, undefined);
  // Occurrence 0 emitted started pill + completed pill.
  assert.equal(f.appendedMessages.filter(m => m.message.id.endsWith(':pill')).length, 2);

  // Simulate initial grant expiring before occurrence 1 -> controller renews grant cleanly
  // AND reuses the prior recurring worker session instead of spawning a duplicate!
  const initialGrant = f.grants.get(task.id);
  initialGrant.expiresAt = Date.parse('2026-12-20T09:00:00+08:00');
  f.setTime(Date.parse('2026-12-21T09:00:00+08:00'));
  await f.controller.tick();
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'running');
  assert.equal(f.dispatchRequests[1].input.sessionId, firstSessionId);
  assert.equal(task.receipt.sessionId, firstSessionId);
  assert.equal(f.grantRequests.length, 2);
  assert.equal(f.grantRequests[1].taskId, `${task.id}:occ:1`);
  assert.equal(f.grantRequests[1].allowProjectless, true);
  assert.ok(f.cancelledGrants.includes(initialGrant.id));
  assert.notEqual(f.dispatchRequests[1].input.idempotencyKey, firstKey);

  // Complete occurrence 1 -> re-arms to Wednesday 2026-12-23 09:00 with occurrence = 2.
  const msg1 = f.messages.get(task.receipt.messageId);
  f.messages.set(msg1.id, { ...msg1, status: 'completed', result: '周一晨报已完成' });
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'scheduled');
  assert.equal(task.occurrence, 2);
  assert.equal(task.startAt, Date.parse('2026-12-23T09:00:00+08:00'));

  // Both grants must remain attributable after rotation and notification delivery.
  f.restart();
  const history = async () => {
    const rows = [];
    let offset = 0;
    do {
      const page = await f.controller.managementStatus('assistant', { taskId: task.id, timeline: true, offset, limit: 3 });
      rows.push(...(page.completedRuns ?? []));
      offset = page.timeline.nextOffset;
    } while (offset !== null);
    return rows;
  };
  const verified = await history();
  assert.deepEqual(verified.map(row => [row.occurrence, row.attempt, row.receipt?.messageId, row.summary]), [
    [0, 0, msg0.id, '周五晨报已完成'], [1, 0, msg1.id, '周一晨报已完成'],
  ]);
  const detail = await f.controller.managementStatus('assistant', { taskId: task.id });
  assert.deepEqual(detail.completedRuns, verified.slice(-1));
  assert.equal(detail.task.receipt, undefined);
  assert.equal(detail.task.summary, undefined);
  assert.equal(JSON.stringify(verified).includes('grantId'), false);
  const unavailable = { occurrence: 0, attempt: 0, status: 'unavailable' };
  for (const patch of [{ sourceSessionId: 'other' }, { targetSessionId: 'other' }, { result: 'changed' }, { status: 'running' }]) {
    f.messages.set(msg0.id, { ...msg0, status: 'completed', result: '周五晨报已完成', ...patch });
    assert.deepEqual(await history(), [unavailable, verified[1]]);
  }
  f.messages.delete(msg0.id);
  assert.deepEqual(await history(), [unavailable, verified[1]]);
  const project = initialGrant.projectPath;
  initialGrant.projectPath = 'D:/unrelated';
  f.messages.set(msg0.id, { ...msg0, status: 'completed', result: '周五晨报已完成' });
  assert.deepEqual(await history(), [unavailable, verified[1]]);
  initialGrant.projectPath = project;
  assert.deepEqual(await history(), verified);
  const unavailableBoth = [unavailable, { ...unavailable, occurrence: 1 }];
  f.identities.delete('assistant');
  assert.deepEqual(await history(), unavailableBoth);
  f.identities.add('assistant');
  const worker = f.sessions.find(session => session.id === firstSessionId);
  worker.projectPath = 'D:/other';
  assert.deepEqual(await history(), unavailableBoth);
  delete worker.projectPath;
  const active = f.dispatchRequests.at(-1).grantId;
  f.cancelledGrants.push(active);
  assert.deepEqual(await history(), unavailableBoth);
  f.cancelledGrants.pop();
  const path = join(f.dir, 'assistant', 'tasks.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  for (const patch of [{ grantId: active }, { attempt: 1 }, { receipt: { ...verified[0].receipt, sessionId: 'other' } }]) {
    const changed = structuredClone(saved);
    Object.assign(changed.completedRuns[0], patch);
    await writeFile(path, JSON.stringify(changed));
    f.restart();
    assert.deepEqual(await history(), [{ ...unavailable, attempt: patch.attempt ?? 0 }, verified[1]]);
  }
  await writeFile(path, JSON.stringify(saved));
  f.restart();
  assert.deepEqual(await history(), verified);

  // Security check: if assistant permission ceiling was raised to 'auto' and grant expires
  // (e.g. rescheduled beyond the 7-day grant lifetime), renewal MUST fail closed without escalating.
  const farNext = Date.parse('2026-12-30T09:00:00+08:00');
  await f.controller.control({ id: task.id, action: 'reschedule', startAt: farNext });
  f.setPermissionCeiling('auto');
  f.setTime(farNext);
  await f.controller.tick();
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'needs_confirmation');
  assert.match(task.reason, /权限/);

  // Cancelling stops the recurring series cleanly (stop barrier settles on tick).
  await f.controller.control({ id: task.id, action: 'cancel' });
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'cancelled');
  assert.deepEqual(await history(), []);
});

test('aborting a running scheduled worker settles without needs_confirmation badge or duplicate canned bubble', async t => {
  const f = await makeControllerFixture(t);
  const startAtIso = '2026-12-18T10:00:00+08:00';
  const startAtMs = Date.parse(startAtIso);

  // 1) One-shot scheduled task aborted by user settles directly to cancelled with no canned attention bubble.
  await f.controller.proposeTask('assistant', 'call-abort-oneshot', {
    title: '单次新闻检索',
    objective: '搜 3 条 AI 新闻',
    acceptance: '附来源链接',
    startAt: startAtIso,
  });
  f.setTime(startAtMs);
  await f.controller.tick();
  await f.controller.tick();
  let task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'running');
  const pillsBefore = f.appendedMessages.filter(m => m.message.id.endsWith(':pill')).length;
  assert.equal(pillsBefore, 1);

  const msg = f.messages.get(task.receipt.messageId);
  f.messages.set(msg.id, { ...msg, status: 'cancelled' });
  await f.controller.tick();
  task = (await f.controller.snapshot()).tasks[0];
  assert.equal(task.state, 'cancelled');
  assert.equal(f.appendedMessages.filter(m => m.message.role === 'assistant').length, 0);

  // 2) Recurring scheduled task whose current worker run is aborted re-arms to the next cycle cleanly.
  await f.controller.proposeTask('assistant', 'call-abort-recurring', {
    title: '每日新闻检索',
    objective: '搜 3 条 AI 新闻',
    acceptance: '附来源链接',
    startAt: '2026-12-18T11:00:00+08:00',
    recurrence: 'daily',
  });
  f.setTime(Date.parse('2026-12-18T11:00:00+08:00'));
  await f.controller.tick();
  await f.controller.tick();
  let recTask = (await f.controller.snapshot()).tasks.find(item => item.title === '每日新闻检索');
  assert.equal(recTask.state, 'running');

  const recMsg = f.messages.get(recTask.receipt.messageId);
  f.messages.set(recMsg.id, { ...recMsg, status: 'cancelled' });
  await f.controller.tick();
  recTask = (await f.controller.snapshot()).tasks.find(item => item.title === '每日新闻检索');
  assert.equal(recTask.state, 'scheduled');
  assert.equal(recTask.occurrence, 1);
  assert.equal(recTask.startAt, Date.parse('2026-12-19T11:00:00+08:00'));
  assert.equal(f.appendedMessages.filter(m => m.message.role === 'assistant').length, 0);
});

test('known targets schedule without discovery while invalid targets and directory reads stay denied', async t => {
  const f = await makeControllerFixture(t);
  f.sessions.push({ id: 'known-worker', title: 'Existing worker' });
  f.sessions.push({ id: 'archived-worker', archivedAt: '2026-12-17T00:00:00Z' });
  const input = { sessionId: 'known-worker', title: 'Resume the agreed work', message: 'Continue the agreed work', startAt: '2026-12-18T05:05:00+08:00' };

  // Knowing an ID does not make an invalid target reusable or an ordinary source authorized.
  for (const sessionId of ['missing-worker', 'archived-worker', 'assistant']) {
    await assert.rejects(f.controller.proposeTask('assistant', `invalid-${sessionId}`, { ...input, sessionId }), /不可复用/);
  }
  await assert.rejects(f.controller.proposeTask('ordinary-chat', 'unauthorized-source', input), /PERMISSION_DENIED/);
  assert.equal(f.grantRequests.length, 0);

  const booked = await f.controller.proposeTask('assistant', 'known-target', input);
  assert.equal(booked.status, 'scheduled');
  assert.equal(booked.targetSessionId, input.sessionId);
  assert.equal(f.grantRequests.length, 1);
  assert.equal(f.sessionLookups.length, 0);
  f.setTime(Date.parse(input.startAt));
  await f.controller.tick();
  await f.controller.tick();
  assert.equal(f.dispatchRequests.length, 1);
  assert.ok(f.grants.has(f.dispatchRequests[0].grantId));
  assert.equal(f.dispatchRequests[0].input.sessionId, input.sessionId);
  assert.equal(f.dispatchRequests[0].input.content, input.message);
  assert.equal(f.sessionLookups.length, 0);

  // Independent permission probe after delivery: success did not grant directory access.
  await assert.rejects(f.controller.managementStatus('assistant', { sessionQuery: input.sessionId }), /Cross-project read access is disabled/);
  assert.equal(f.sessionLookups.length, 1);
  assert.equal(f.dispatchRequests.length, 1);
});

test('scheduled direct message to an existing session sends verbatim content, preserves target model, and supports recurrence', async t => {
  const f = await makeControllerFixture(t);
  // Seed an existing projectless failed worker session (matching the real 05:05 resume scenario)
  // and an existing project-bound worker session.
  f.sessions.push({ id: '8fc76aba-codex', title: '查找 .codex 下的会话记录', updatedAt: '2026-12-18T01:00:00Z' });
  f.sessions.push({ id: 'proj-worker-1', projectPath: f.dir, title: '项目工作会话', updatedAt: '2026-12-18T01:00:00Z' });

  // Reject direct message without both startAt and sessionId.
  await assert.rejects(
    f.controller.proposeTask('assistant', 'call-direct-bad-1', {
      title: '缺少会话',
      message: '继续',
      startAt: '2026-12-18T05:05:00+08:00',
    }),
    /startAt 和 sessionId/,
  );

  // Even if the model passes model='gpt-6.1-sol' (which is not enabled for subagent delegation),
  // targeting an existing sessionId ignores dispatch-model overrides and preserves the target session's own model.
  const booked = await f.controller.proposeTask('assistant', 'call-direct-codex', {
    sessionId: '8fc76aba-codex',
    title: '05:05 给 .codex 会话发继续',
    message: '继续',
    model: 'gpt-6.1-sol',
    thinkingLevel: 'high',
    startAt: '2026-12-18T05:05:00+08:00',
  });
  assert.equal(booked.status, 'scheduled');
  assert.equal(booked.targetSessionId, '8fc76aba-codex');
  assert.equal(booked.reusesTargetSessionModel, true);
  assert.equal(booked.directMessage, true);
  assert.equal(booked.modelKey, undefined);
  assert.equal(booked.thinkingLevel, undefined);
  assert.match(booked.notice, /不新建会话，沿用原会话自身模型/);

  // AssistantStatus shows targetSessionId + directMessage and omits fallback modelKey so the model is never misled.
  const status = await f.controller.managementStatus('assistant', { taskId: booked.taskId });
  assert.equal(status.task.targetSessionId, '8fc76aba-codex');
  assert.equal(status.task.directMessage, true);
  assert.equal(status.task.modelKey, undefined);
  assert.equal(status.task.thinkingLevel, undefined);

  // At 05:05, the exact verbatim text '继续' is dispatched directly into 8fc76aba-codex with no task wrapper.
  f.setTime(Date.parse('2026-12-18T05:05:00+08:00'));
  await f.controller.tick();
  await f.controller.tick();
  assert.equal(f.dispatchRequests.length, 1);
  assert.equal(f.dispatchRequests[0].input.sessionId, '8fc76aba-codex');
  assert.equal(f.dispatchRequests[0].input.content, '继续');

  // Auto-resolving projectPath from an existing project-bound worker session + recurring delivery to the same session.
  const recurringBooked = await f.controller.proposeTask('assistant', 'call-direct-proj-rec', {
    sessionId: 'proj-worker-1',
    title: '每日向项目会话发状态检查',
    message: '检查一下今天的构建状态',
    startAt: '2026-12-18T09:00:00+08:00',
    recurrence: 'daily',
  });
  assert.equal(recurringBooked.status, 'scheduled');
  assert.equal(recurringBooked.projectPath?.toLowerCase(), f.dir.replace(/\\/g, '/').toLowerCase());
  assert.equal(recurringBooked.targetSessionId, 'proj-worker-1');
  assert.equal(recurringBooked.modelKey, undefined);

  // Occurrence 0 dispatches verbatim to proj-worker-1.
  f.setTime(Date.parse('2026-12-18T09:00:00+08:00'));
  await f.controller.tick();
  await f.controller.tick();
  assert.equal(f.dispatchRequests.length, 2);
  assert.equal(f.dispatchRequests[1].input.sessionId, 'proj-worker-1');
  assert.equal(f.dispatchRequests[1].input.content, '检查一下今天的构建状态');

  let recTask = (await f.controller.snapshot()).tasks.find(item => item.id === recurringBooked.taskId);
  const msg0 = f.messages.get(recTask.receipt.messageId);
  f.messages.set(msg0.id, { ...msg0, status: 'completed', result: '第 1 天完成' });
  await f.controller.tick();
  recTask = (await f.controller.snapshot()).tasks.find(item => item.id === recurringBooked.taskId);
  assert.equal(recTask.state, 'scheduled');
  assert.equal(recTask.occurrence, 1);

  // Occurrence 1 still targets the exact same proj-worker-1 instead of tripping workSessionId exclusion.
  f.setTime(Date.parse('2026-12-19T09:00:00+08:00'));
  await f.controller.tick();
  await f.controller.tick();
  assert.equal(f.dispatchRequests.length, 3);
  assert.equal(f.dispatchRequests[2].input.sessionId, 'proj-worker-1');
  assert.equal(f.dispatchRequests[2].input.content, '检查一下今天的构建状态');
  assert.equal(f.dispatchRequests[2].input.allowBusy, true);
});

test('scheduled direct message can be booked while target session is running and dispatches with allowBusy at due time', async t => {
  const f = await makeControllerFixture(t);
  f.sessions.push({ id: 'sleep-worker', title: '执行 sleep 10分钟命令', updatedAt: '2026-12-18T10:15:00Z' });
  f.setSessionStatus('sleep-worker', 'running');
  f.setTime(Date.parse('2026-12-18T10:15:00+08:00'));

  const booked = await f.controller.proposeTask('assistant', 'call-busy-direct', {
    sessionId: 'sleep-worker',
    title: '10:17 给 sleep 会话发继续',
    message: '继续',
    startAt: '2026-12-18T10:17:00+08:00',
  });
  assert.equal(booked.status, 'scheduled');
  assert.equal(booked.targetSessionId, 'sleep-worker');
  assert.equal(booked.directMessage, true);
  assert.equal(f.dispatchRequests.length, 0);

  // At 10:17 while sleep-worker is still running, scheduled directMessage dispatches with allowBusy=true.
  f.setTime(Date.parse('2026-12-18T10:17:00+08:00'));
  await f.controller.tick();
  await f.controller.tick();
  assert.equal(f.dispatchRequests.length, 1);
  assert.equal(f.dispatchRequests[0].input.sessionId, 'sleep-worker');
  assert.equal(f.dispatchRequests[0].input.content, '继续');
  assert.equal(f.dispatchRequests[0].input.allowBusy, true);
  assert.equal(f.dispatchRequests[0].input.notifyOnCompletion, true);
});
