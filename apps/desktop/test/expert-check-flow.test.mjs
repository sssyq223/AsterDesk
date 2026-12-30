import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { HostProcess, SessionSidecarPool } from "@asterdesk/host-runtime";
import { IPC } from "@asterdesk/shared";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../electron/main/runtime/session-coordination.ts");
const { listSessionExperts, expertProcesses } = await import("../electron/main/runtime/session-experts.ts");
const { wireExpertToolBridge } = await import("../electron/main/runtime/expert-resources.ts");
const { markLocalUserPrompt } = await import("../electron/main/runtime/subagent-continuations.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");
import { child } from "./helpers/expert-port.mjs";
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { shortCircuit: true, url: "data:text/javascript,export const shell = {};" };
    if (specifier === "../importers") return next("../importers/index.ts", context);
    return next(specifier, context);
  },
});
const { registerSessionIpc } = await import("../electron/main/ipc/session-ipc.ts").finally(() => hooks.deregister());

async function verifyPrivatePersistence(root, host, sessionId, notifications) {
  const failures = [], checkpoints = [];
  const dir = join(root, "outbox");
  const persistenceOutbox = new PersistenceOutbox(dir, (...args) => failures.push(args));
  const events = notifications.filter(n => n.method === "agent.event").map(n => n.params);
  const { persistAgentEvent, drainPendingPersistence } = createEventPersistence({
    runtimeState: { host: null }, steeringReplies: new Set(),
    activeTurns: new Map([[sessionId, events[0].turnId]]), activeToolCalls: new Map(),
    activeToolCallKey: (session, tool) => `${session}:${tool}`,
    approvedExecutionIdsBySession: new Map(), approvedExecutionTurns: new Map(),
    pendingExecutionFinishes: new Map(), planSubmissionTurnIds: new Set(),
    inflightCheckpointer: { observe: row => checkpoints.push(row), flush: async () => {}, settleIf() {} },
    persistenceOutbox, addActiveTurnUsage() {}, logger: { app: (...args) => failures.push(args) },
    finishTurn: async () => {}, isStaleTerminalEvent: () => false, emitAgentEvent() {},
  });
  for (const envelope of events) persistAgentEvent(envelope);
  await drainPendingPersistence();
  await persistenceOutbox.flush(() => null);
  const queued = await readFile(join(dir, "session-message-outbox.json"), "utf8");
  assert.match(queued, /ACCEPTED_RESULT/);
  assert.doesNotMatch(JSON.stringify([queued, checkpoints]), /REJECTED_DRAFT|PRIVATE_FEEDBACK|PRIVATE_NOTE/);
  await persistenceOutbox.flush(() => host);
  assert.equal(persistenceOutbox.size(), 0);
  const { session } = await host.call("session.get", { id: sessionId });
  assert.match(JSON.stringify(session.messages), /ACCEPTED_RESULT/);
  assert.doesNotMatch(JSON.stringify(session.messages), /REJECTED_DRAFT|PRIVATE_FEEDBACK|PRIVATE_NOTE/);
  assert.deepEqual(failures, []);
}

test("local Agent delivery revises privately, waits for a durable user reply and persists only the accepted message", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST, timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "expert-check-flow-"));
  const path = join(root, "package");
  await mkdir(path);
  const binding = { pluginId: "demo.check-flow", expertId: "review", boundVersion: "v1" };
  const permissions = ["agent.expert"];
  await writeFile(join(path, "index.js"), "throw Error('resident must not start');");
  t.mock.method(expertProcesses, "spawn", child);
  await writeFile(join(path, "entry.mjs"), `export const checks = { review(ctx) {
    if (ctx.candidate.assistantText === "REJECTED_DRAFT") return { action: "revise", message: "PRIVATE_FEEDBACK" };
    if (ctx.revisionCount !== 1 || ctx.candidate.assistantText !== "ACCEPTED_RESULT") throw Error("Unexpected delivery");
    if (!ctx.confirmationReply) return { action: "requestConfirmation", confirmation: {
      title: "Ready?", summary: "Confirm delivery", actions: [{ id: "accept", label: "Deliver", allowNote: true }] } };
    if (ctx.confirmationReply.note !== "PRIVATE_NOTE") throw Error("Missing note");
    return { action: "accept" };
  } };`);
  const version = { entry: "entry.mjs", checks: [{ id: "review", appliesTo: ["delivery"] }] };
  await writeFile(join(path, "manifest.json"), JSON.stringify({ id: binding.pluginId, name: "Check flow", schemaVersion: 1,
    version: "1.0.0", main: "index.js", permissions, contributes: {
      experts: [{ id: "review", label: "Review", latest: "v1", versions: { v1: version } }],
    } }));
  const requests = [], notifications = [];
  const model = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const step = requests.push(JSON.parse(body)) - 1;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ id: "response-" + step, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0,
      delta: { role: "assistant", content: step ? "ACCEPTED_RESULT" : "REJECTED_DRAFT" }, finish_reason: null }] }) + "\n\n");
    res.write("data: " + JSON.stringify({ id: "response-" + step, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(root, "profile"), onStderr() {} });
  const sidecar = new SessionSidecarPool({ launch: { command: process.execPath, args: [resolve("packages/agent-runtime/dist/sidecar.js")] }, onStderr() {} });
  t.after(async () => { await sidecar.dispose(); await expertProcesses.releaseAll(); await host.dispose(); model.closeAllConnections(); await new Promise(r => model.close(r)); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await host.handshake();
  await host.call("plugins.loadDev", { path, grantedPermissions: permissions });
  const choices = await listSessionExperts(host, undefined);
  assert.equal(choices.experts.length, 1);
  assert.deepEqual(choices.experts[0].binding, binding);
  const { session } = await host.call("experts.createPromptSession", { binding: choices.experts[0].binding, mode: "agent" });
  const activeTurns = new Map(), handlers = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const provider = { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "", authKind: "none",
    modelConfig: { source: "generic", input: ["text"], contextWindow: 128_000, maxTokens: 4096 } };
  sidecar.setHost(host);
  wireExpertToolBridge(sidecar, () => host, activeTurns, expertProcesses, async () => { throw Error("ordinary Skill route must not load private skills"); });
  sidecar.onNotification((method, params) => notifications.push({ method, params }));
  const deps = {
    ...coordination, activeTurns, registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => undefined,
    logger: { app() {}, flushChild() {} }, activeTurnUsages: new Map(), activeToolCalls: new Map(),
    approvedExecutionIdsBySession: new Map(), approvedExecutionTurns: new Map(), claimedExecutionSessions: new Map(),
    persistenceOutbox: { drainSession: async () => true }, cancelSessionTools() {}, agentExtensions: { cancelPrompts() {} },
    setNotificationViewingSessionId() {}, sendToRenderer() {}, emitAgentEvent() {}, isQuitting: () => false,
    resolveAgentRuntimeLaunch: async sessionId => ({ providerId: "fixture", modelId: "fixture", sidecarParams: { sessionId, mode: "agent", provider, thinkingLevel: "off", commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true }, allowSubagents: true, subagents: [] } }),
    finishTurn: async (sessionId, status, _code, options) => {
      await expertProcesses.finish(sessionId, options.turnId, status === "completed");
      await host.call("session.endTurn", { turnId: options.turnId, status }); activeTurns.delete(sessionId);
    },
  };
  registerAgentIpc(deps);
  registerSessionIpc(deps);
  const shown = Promise.withResolvers();
  expertProcesses.confirmations.onChange = ({ card }) => { if (card) shown.resolve(card); };
  t.after(() => { expertProcesses.confirmations.onChange = undefined; });
  const input = { sessionId: session.id, content: "Prepare a response." };
  markLocalUserPrompt(input);
  const ended = Promise.withResolvers();
  sidecar.onNotification((method, envelope) => { if (method === "agent.event" && envelope.event?.type === "agent_end") ended.resolve(envelope); });
  await handlers.get(IPC.invoke.agentPrompt)(input);
  const card = await Promise.race([shown.promise, ended.promise]);
  assert.equal(card.status, "pending", JSON.stringify(notifications).slice(-1400));
  const sessionId = session.id;
  const invoke = (key, args) => handlers.get(IPC.invoke[key])({ sessionId, ...args });
  assert.deepEqual(await invoke("expertConfirmationGet"), { card });
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1]), /PRIVATE_FEEDBACK/);
  assert.doesNotMatch(JSON.stringify(notifications), /REJECTED_DRAFT|PRIVATE_FEEDBACK|ACCEPTED_RESULT/);
  const reply = { confirmationId: card.confirmationId, actionId: "accept", note: "PRIVATE_NOTE" };
  await invoke("expertConfirmationResolve", reply);
  await ended.promise;
  await assert.rejects(invoke("expertConfirmationResolve", reply));
  assert.deepEqual(await invoke("expertConfirmationGet"), { card: null });
  assert.doesNotMatch(JSON.stringify(notifications), /REJECTED_DRAFT|PRIVATE_FEEDBACK|PRIVATE_NOTE/);
  assert.equal(requests.length, 2);
  await verifyPrivatePersistence(root, host, sessionId, notifications);
  const turnId = activeTurns.get(session.id);
  await expertProcesses.finish(session.id, turnId, true);
  await host.call("session.endTurn", { turnId, status: "completed" });
  activeTurns.delete(session.id);
  coordination.releaseTurnClaims(session.id, turnId);
});
