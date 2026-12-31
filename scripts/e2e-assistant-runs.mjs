// Real desktop grants, deliveries and results; the worker turn is driven locally without a provider.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { register } from 'node:module';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { HostProcess } from '../packages/host-runtime/dist/host-process.js';

register(new URL('../apps/desktop/test/helpers/ts-import-hooks.mjs', import.meta.url));
const { createAssistantController } = await import('../apps/desktop/electron/main/services/assistant-controller.ts');
const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(process.env.CARGO_TARGET_DIR ?? 'target', 'debug', 'asterdesk-host-core.exe'));
const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'assistant-runs-'));
const dataDir = join(root, 'data');
const env = { HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
  XDG_CONFIG_HOME: root, XDG_DATA_HOME: root, ASTERDESK_DATA_DIR: dataDir, PI_SCRATCH_DIR: root };
let host, api, sessionId, now = Date.now();
const grants = [], errors = [];
async function revoke(grantId) {
  await host.call('session.collaboration.taskGrant.revoke', {
    grantId, sourceSessionId: sessionId, pluginId: 'asterdesk.desktop-assistant',
  });
}
async function boot() {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr() {} });
  await host.handshake();
  api = createAssistantController({ dataDir, host: () => host, available: () => true,
    now: () => now, changed() {}, reminderDelivered() {}, log: error => errors.push(String(error)),
    collaboration: {
      async drain() {}, async settle() {}, async resolveDesktopTaskModel() { return {}; },
      async createDesktopTaskGrant(sourceSessionId, input) {
        const { grant } = await host.call('session.collaboration.taskGrant.createDesktop', {
          sourceSessionId, taskId: input.taskId, expiresAt: Date.now() + 3600000,
          allowProjectless: true, providerId: 'test', modelId: 'local', maxDeliveries: 8,
        });
        grants.push(grant.id);
        return grant;
      },
      cancelDesktopTask: revoke,
      async dispatchTaskGrant(grantId, input) {
        const { message } = await host.call('session.collaboration.taskGrant.dispatch', {
          grantId, content: input.content, idempotencyKey: input.idempotencyKey,
          sessionId: input.sessionId, title: input.title,
        });
        return { sessionId: message.targetSessionId, messageId: message.id };
      },
    },
  });
}
async function finish(receipt, content) {
  const { turnId } = await host.call('session.beginTurn', {
    sessionId: receipt.sessionId, sessionMessageId: receipt.messageId, providerId: 'test', modelId: 'local',
  });
  await host.call('session.appendMessage', { sessionId: receipt.sessionId, turnId, message: {
    id: randomUUID(), role: 'assistant', content, createdAt: new Date().toISOString(), status: 'complete',
  } });
  await host.call('session.endTurn', { turnId, status: 'completed', createNotification: false });
  await host.call('session.collaboration.settle', { turnId });
}
try {
  await mkdir(join(dataDir, 'assistant'), { recursive: true });
  await boot();
  sessionId = (await host.call('session.create', { title: 'Assistant', mode: 'agent', projectPath: root })).session.id;
  await host.call('session.configure', { id: sessionId, mode: 'agent', permissionMode: 'ask' });
  await host.call('session.assistant.register', { sessionId });
  await writeFile(join(dataDir, 'assistant', 'controller.json'), JSON.stringify({ version: 1,
    primarySessionId: sessionId, sessions: [{ sessionId }], registrations: [], reports: [] }));
  const booked = await api.proposeTask(sessionId, 'daily-report', { title: 'Daily report', objective: 'Report changes',
    acceptance: 'List the changes', startAt: new Date(now + 120000).toISOString(), recurrence: { frequency: 'daily' } });
  assert.equal(booked.status, 'scheduled');
  const task = async () => (await api.snapshot()).tasks[0];
  const receipts = [];
  for (const occurrence of [0, 1]) {
    now = (await task()).startAt;
    await api.tick(); await api.tick();
    const row = await task();
    assert.equal(row.state, 'running', JSON.stringify([row.reason, row.lastError, errors]));
    receipts.push(row.receipt);
    await finish(row.receipt, 'Report ' + occurrence);
    await api.tick();
    assert.equal((await task()).occurrence, occurrence + 1, JSON.stringify([(await task()).reason, errors]));
  }
  assert.equal(new Set(grants).size, 2);
  assert.ok((await host.call('session.collaboration.taskGrant.get', { grantId: grants[0] })).grant.revokedAt);
  await host.dispose();
  await boot();
  const taskId = (await task()).id;
  async function history() {
    const runs = [];
    let offset = 0;
    do {
      const page = await api.managementStatus(sessionId, { taskId, timeline: true, offset, limit: 3 });
      runs.push(...(page.completedRuns ?? []));
      offset = page.timeline.nextOffset;
    } while (offset != null);
    return runs;
  }
  assert.deepEqual(await history(), receipts.map((receipt, occurrence) => ({
    occurrence, attempt: 0, status: 'verified', receipt, summary: 'Report ' + occurrence,
  })), JSON.stringify(errors));
  console.log('PASS real desktop grant rotation and two paged receipts across restart');
  const removeWorker = process.argv.includes('--delete-worker');
  if (removeWorker) {
    assert.equal(receipts[0].sessionId, receipts[1].sessionId);
    await host.call('session.delete', { id: receipts[0].sessionId });
  } else {
    await revoke(grants[1]);
  }
  assert.deepEqual(await history(), [0, 1].map(occurrence => ({ occurrence, attempt: 0, status: 'unavailable' })));
  console.log(removeWorker ? 'PASS deleted worker hides both results' : 'PASS current grant revocation hides both results');
} finally {
  await host?.dispose();
  await rm(root, { recursive: true, force: true });
}
