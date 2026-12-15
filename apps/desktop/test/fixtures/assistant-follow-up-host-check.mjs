/**
 * Offline managed-task journey. Build the JS packages and Rust Host first.
 * Use the real controller, grant service, storage and receipt settlement.
 * Only runtime admission and the worker's answers are synthetic.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { HostProcess } from "../../../../packages/host-runtime/dist/host-process.js";
import { resolveHostBinary } from "../../../../scripts/e2e/host.mjs";

register(new URL("../helpers/ts-import-hooks.mjs", import.meta.url));
const { createAssistantController } = await import("../../electron/main/services/assistant-controller.ts");
const { createSessionCollaborationService, readSessionCollaboration } =
  await import("../../electron/main/services/session-collaboration.ts");

const binaryPath = process.env.ASTERDESK_HOST_TEST_BINARY || resolveHostBinary();
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "assistant-follow-up-"));
const dataDir = join(directory, "data");
const projectPath = join(directory, "project");
const env = {
  HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
  XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory, ASTERDESK_AGENTS_DIR: join(directory, "agents"),
  PI_SCRATCH_DIR: directory,
};
const admissions = [];
const activeTurns = new Map();
const interrupts = [];
const errors = [];
const drop = "Fixture lost the dispatch acknowledgement";
let loseNextDispatch = false;
let lost;
let host;
let controller;
let owner;
// Grant expiration is limited to 24 hours from the real Host clock.
let now = Date.now() - 300_000;

async function append(sessionId, turnId, role, content) {
  const message = { id: randomUUID(), role, content, status: "complete", createdAt: new Date().toISOString() };
  await host.call("session.appendMessage", { sessionId, turnId, message });
}

const bridge = {
  queue: { list: () => [], cancelSessionMessage: async () => {} },
  async interruptSessionMessage(sessionId, turnId) {
    // Acknowledge the request but hold the actual turn end until the test releases it.
    assert.equal(activeTurns.get(sessionId), turnId);
    interrupts.push({ sessionId, turnId });
  },
  agentHost: {
    async startTurn(_principal, { sessionId, input }) {
      assert.notEqual(sessionId, owner, "managed transitions must not start an assistant turn");
      const { session } = await host.call("session.get", { id: sessionId, messageLimit: 1, contentLimit: 1 });
      const canonical = path => process.platform === "win32" ? normalize(path).toLowerCase() : normalize(path);
      assert.equal(canonical(session.projectPath), canonical(projectPath));
      const { turnId } = await host.call("session.beginTurn", {
        sessionId, sessionMessageId: input.sessionMessageId, providerId: session.providerId, modelId: session.modelId,
      });
      await append(sessionId, turnId, "user", input.text);
      admissions.push({ sessionId, turnId, messageId: input.sessionMessageId });
      activeTurns.set(sessionId, turnId);
      return { turn: { id: turnId, status: "running" } };
    },
  },
};

async function start({ controllerOnly = false } = {}) {
  await controller?.stop();
  if (!controllerOnly) {
    await host?.dispose();
    activeTurns.clear();
    host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
    await host.handshake();
  }
  // Losing the RPC reply leaves the durable queued receipt before runtime admission.
  const transport = {
    async call(method, params) {
      const result = await host.call(method, params);
      if (loseNextDispatch && method === "session.collaboration.taskGrant.dispatch") {
        loseNextDispatch = false;
        lost = { grantId: params.grantId, sessionId: result.message.targetSessionId, messageId: result.message.id };
        throw Error(drop);
      }
      return result;
    },
  };
  const collaboration = createSessionCollaborationService({
    getHost: () => transport, getBridge: () => bridge, getSidecar: () => ({}),
    getActiveTurn: sessionId => activeTurns.get(sessionId), flushTranscript: async () => true,
    isPluginLoaded: () => false, isQuitting: () => false, onChanged() {},
    log: message => errors.push(message),
  });
  controller = createAssistantController({
    dataDir, host: () => host, available: () => true, now: () => now, collaboration,
    readReportStatus: (sessionId, messageId) => readSessionCollaboration(host, null, sessionId, messageId),
    changed() {}, log: error => errors.push(String(error.error ?? error)),
  });
  const assistant = await controller.open();
  assert.equal(assistant.projectPath, undefined);
  if (owner) assert.equal(assistant.sessionId, owner);
  owner = assistant.sessionId;
}

async function status(taskId) {
  return (await controller.managementStatus(owner, { taskId })).task;
}

async function confirm(title, options = {}) {
  const { proposalId, status: stage } = await controller.proposeTask(owner, randomUUID(), {
    projectPath, title, objective: "Read the fixture", acceptance: "Return a short report",
    ...(options.reportAt && { reportAt: options.reportAt }),
  });
  assert.equal(stage, "awaiting_user_confirmation");
  assert.equal(await status(proposalId), null);
  const { proposals } = await controller.snapshot();
  const { createdAt, candidates, ...input } = proposals.find(row => row.requestId === proposalId);
  const choice = { ...input, ...options };
  await controller.create(choice);
  await controller.create(choice);
  assert.equal((await status(proposalId)).state, "pending");
  return proposalId;
}

async function dispatch() {
  await controller.tick();
  await controller.tick();
}

async function finish(taskId, summary) {
  const { receipt } = await status(taskId);
  const { sessionId, turnId } = admissions.find(turn => turn.messageId === receipt.messageId);
  await append(sessionId, turnId, "assistant", summary);
  await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  activeTurns.delete(sessionId);
  await controller.settle(sessionId, turnId);
  const { message } = await host.call("session.collaboration.result", receipt);
  assert.equal(message.status, "completed");
  assert.equal(message.result, summary);
  return { ...receipt, turnId };
}

try {
  await mkdir(projectPath);
  await start();
  await host.call("projects.create", { path: projectPath });
  const { provider } = await host.call("providers.create", {
    name: "Offline", authKind: "none", baseUrl: "http://127.0.0.1:1/v1", defaultModelId: "offline",
  });
  await host.call("settings.set", { defaultProviderId: provider.id, defaultModelId: "offline" });

  const direct = await confirm("Default review policy");
  assert.equal(admissions.length, 0);
  await dispatch();
  assert.equal((await status(direct)).state, "running");
  await assert.rejects(controller.control({ id: direct, action: "complete" }));
  const returned = await finish(direct, "Worker returned its findings");
  assert.equal((await status(direct)).canAccept, true);
  await controller.settle(returned.sessionId, returned.turnId);
  await dispatch();
  assert.equal(admissions.length, 1);
  assert.equal((await status(direct)).userAccepted, false);
  await controller.control({ id: direct, action: "complete" });
  assert.equal((await status(direct)).userAccepted, true);

  const reportAt = now + 30_000;
  const reviewed = await confirm("Review opted in", { independentReview: true, reportAt });
  await controller.settle(returned.sessionId, returned.turnId);
  assert.equal((await status(reviewed)).state, "pending", "unrelated settlement cannot dispatch a new task");
  await dispatch();
  const work = await finish(reviewed, "Executor claims success");
  const pendingReview = await status(reviewed);
  assert.equal(pendingReview.phase, "review");
  assert.equal(pendingReview.canAccept, false);
  assert.equal(admissions.length, 2);
  await controller.control({ id: reviewed, action: "pause" });
  await start();
  await dispatch();
  assert.equal((await status(reviewed)).state, "paused");
  assert.equal(admissions.length, 2);
  await controller.control({ id: reviewed, action: "resume" });
  await dispatch();
  const reviewer = await status(reviewed);
  assert.equal(reviewer.state, "reviewing");
  assert.notEqual(reviewer.receipt.sessionId, work.sessionId);
  assert.equal(admissions.length, 3);
  const finding = "Independent review found a blocker";
  await finish(reviewed, finding);
  await controller.settle(work.sessionId, work.turnId);
  const decision = await status(reviewed);
  assert.equal(decision.state, "needs_confirmation");
  assert.equal(decision.summary, finding);
  assert.equal(decision.userAccepted, false);
  assert.equal((await controller.snapshot()).reports.length, 0);
  now = reportAt;
  await controller.tick();
  await start();
  await controller.tick();
  const { reports } = await controller.snapshot();
  assert.equal(reports.length, 1);
  assert.equal(reports[0].taskId, reviewed);
  assert.equal(reports[0].summary, finding);
  assert.equal(reports[0].state, "needs_confirmation");
  assert.equal(admissions.length, 3);
  assert.deepEqual(errors, []);

  const cancelled = await confirm("Lost review dispatch", { independentReview: true });
  await dispatch();
  const prior = await finish(cancelled, "Original work must survive review cancellation");
  assert.equal((await status(cancelled)).phase, "review");
  loseNextDispatch = true;
  await dispatch();
  assert.ok(lost);
  assert.notEqual(lost.sessionId, prior.sessionId);
  const ownership = { grantId: lost.grantId, messageId: prior.messageId, idempotencyKey: cancelled + ":work:0" };
  assert.deepEqual(await host.call("session.collaboration.taskGrant.ownsReceipt", ownership), { owned: true });
  assert.equal((await status(cancelled)).receipt, undefined);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].includes(drop));
  errors.length = 0;
  const workerCount = (await host.call("session.list")).sessions.length;
  await controller.control({ id: cancelled, action: "cancel" });
  // Keep Rust alive so restart recovery cannot mask a missing cancellation.
  await start({ controllerOnly: true });
  await controller.tick();
  assert.equal((await status(cancelled)).state, "cancelled");
  const { grant } = await host.call("session.collaboration.taskGrant.get", { grantId: lost.grantId });
  assert.ok(grant.revokedAt);
  const { message } = await host.call("session.collaboration.result", {
    sessionId: lost.sessionId, messageId: lost.messageId,
  });
  assert.equal(message.status, "cancelled");
  const original = await host.call("session.collaboration.message", { messageId: prior.messageId });
  assert.equal(original.message.status, "completed");
  await start();
  now += 120_000;
  await dispatch();
  assert.equal((await status(cancelled)).state, "cancelled");
  assert.equal((await host.call("session.list")).sessions.length, workerCount);
  assert.equal(admissions.length, 4);

  const stopping = await confirm("Cancel a running worker", { independentReview: true });
  await dispatch();
  const { receipt } = await status(stopping);
  const { sessionId, turnId } = admissions.find(turn => turn.messageId === receipt.messageId);
  await controller.control({ id: stopping, action: "cancel" });
  await controller.tick();
  assert.equal((await status(stopping)).state, "cancelling");
  assert.ok(interrupts.some(event => event.sessionId === sessionId && event.turnId === turnId));
  await start({ controllerOnly: true });
  await controller.tick();
  assert.equal((await host.call("session.collaboration.result", receipt)).message.status, "running");
  assert.equal((await status(stopping)).state, "cancelling", "an interrupt request is not a terminal receipt");
  await host.call("session.endTurn", { turnId, status: "aborted", createNotification: false });
  activeTurns.delete(sessionId);
  await controller.settle(sessionId, turnId);
  assert.equal((await host.call("session.collaboration.result", receipt)).message.status, "cancelled");
  assert.equal((await status(stopping)).state, "cancelled");
  await start();
  await dispatch();
  assert.equal((await status(stopping)).state, "cancelled");
  assert.equal(admissions.length, 5, "cancellation must prevent review or redispatch");
  assert.deepEqual((await controller.snapshot()).reports, reports);
  const { session } = await host.call("session.get", { id: owner });
  assert.deepEqual(session.messages, [], "routine task updates cannot fill the assistant transcript");
  assert.deepEqual(errors, []);
  console.log("PASS: projectless owner, consent, settlement, paused review, single report, lost receipt and running cancellation across restarts");
} finally {
  await controller?.stop();
  await host?.dispose();
  await rm(directory, { recursive: true, force: true, maxRetries: 5 });
}
