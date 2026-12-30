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
import { child } from "./helpers/expert-port.mjs";
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") return { shortCircuit: true, url: "data:text/javascript,export const shell = {};" };
    if (specifier === "../importers") return next("../importers/index.ts", context);
    return next(specifier, context);
  },
});
const { registerSessionIpc } = await import("../electron/main/ipc/session-ipc.ts").finally(() => hooks.deregister());

// Opt in with a freshly built Host and built agent-runtime/host-runtime packages.
// Only the Electron utilityProcess transport is replaced: expert-port starts a real Node child.
const { createPlanRuntime } = await import("../electron/main/runtime/plans.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");
const hostBinary = process.env.ASTERDESK_PROFILE_TEST_HOST;
const skip = !hostBinary && "Set ASTERDESK_PROFILE_TEST_HOST to the newly built Host executable";
const rejected = { title: "Rejected draft", markdown: "# Goal\nREJECTED_DRAFT\n## Acceptance criteria\n- Verify the result\n## Boundaries\n- No production access", question: "Review rejected draft?" };
const accepted = { title: "Accepted proposal", markdown: "# Goal\nACCEPTED_PROPOSAL\n## Acceptance criteria\n- Verify the result\n## Boundaries\n- No production access", question: "Publish this exact proposal?" };
const privateData = /PRIVATE_FEEDBACK|PRIVATE_NOTE|PRIVATE_SKILL_BODY|PRIVATE_ROLE_PROMPT|PRIVATE_TOOL_DESCRIPTION/;

async function fixture(t, mode, completeGoal = false) {
  assert.ok(process.env.PI_SCRATCH_DIR, "A session scratch directory is required");
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "expert-surface-flow-"));
  const path = join(root, "package"), projectPath = join(root, "workspace");
  const profile = join(root, "profile"), tracePath = join(root, "checks.jsonl");
  const binding = { pluginId: "demo.surface-flow", expertId: "review", boundVersion: "v1" };
  const permissions = ["agent.expert"];
  const requests = [], notifications = [], hostEvents = [], mcpStarts = [];
  let host, sidecar, model;
  t.after(async () => {
    expertProcesses.confirmations.onChange = undefined;
    await sidecar?.dispose();
    await expertProcesses.releaseAll();
    expertProcesses.configureResources({});
    await host?.dispose();
    if (model) {
      model.closeAllConnections();
      await new Promise(r => model.close(r));
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(path); await mkdir(projectPath);
  await writeFile(join(path, "index.js"), "throw Error('resident must not start');");
  await writeFile(join(path, "review.md"), "---\nname: Private skill\n---\nPRIVATE_SKILL_BODY\n");
  await writeFile(join(path, "entry.mjs"), `
    import { appendFileSync } from "node:fs";
    const rejected = ${JSON.stringify(rejected)}, accepted = ${JSON.stringify(accepted)};
    export const tools = { privateReview() { throw Error("Private tools must not run"); } };
    export const checks = { review(ctx) {
      appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(ctx) + "\\n");
      if (!["planDraft", "goalStage"].includes(ctx.surface)) throw Error("Wrong check surface");
      const candidate = ctx.candidate;
      const expected = ctx.revisionCount === 0 ? rejected : accepted;
      if (ctx.surface === "planDraft" && (candidate.planTitle !== expected.title || candidate.planMarkdown !== expected.markdown ||
          candidate.planQuestion !== expected.question)) throw Error("Candidate differs from proposal");
      if (ctx.surface === "goalStage" && candidate.stageSummary !== (ctx.revisionCount === 0 ? "Completion needs revision" : "All goal criteria verified")) throw Error("Wrong completion summary");
      if (ctx.revisionCount === 0) return { action: "revise", message: "PRIVATE_FEEDBACK" };
      if (ctx.revisionCount !== 1) throw Error("Unexpected revision count");
      if (!ctx.confirmationReply) return { action: "requestConfirmation", confirmation: {
        title: "Publish proposal?", summary: "Confirm the reviewed proposal", actions: [
          { id: "accept", label: "Publish", allowNote: true }
        ] } };
      if (ctx.confirmationReply.actionId !== "accept" || ctx.confirmationReply.note !== "PRIVATE_NOTE") throw Error("Missing confirmation");
      return { action: "accept" };
    } };
  `);
  const version = {
    entry: "entry.mjs", prompt: "Review the proposed contract before publishing.",
    privateTools: [{ name: "privateReview", description: "PRIVATE_TOOL_DESCRIPTION" }],
    skills: ["review.md"],
    privateMcpServers: [{ id: "private", transport: "stdio", command: "node", args: ["must-not-start.mjs"] }],
    subagents: { inheritGlobal: false, local: [{ name: "privateReviewer", description: "Private reviewer", prompt: "PRIVATE_ROLE_PROMPT" }] },
    roles: { main: { tools: ["privateReview"], skills: ["review.md"], mcp: ["private"] }, privateReviewer: {} },
    checks: [{ id: "review", appliesTo: ["planDraft", "goalStage"] }],
  };
  await writeFile(join(path, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id: binding.pluginId, name: "Surface flow", version: "1.0.0", main: "index.js", permissions,
    contributes: { experts: [{ id: "review", label: "Review", latest: "v1", versions: { v1: version } }] },
  }));
  t.mock.method(expertProcesses, "spawn", child);
  expertProcesses.configureResources({ openMcp: async (...args) => {
    mcpStarts.push(args);
    assert.ok(completeGoal && executionPhase, "Plan/Goal checks must not start private MCP");
    return { connect: async () => [], callTool: async () => { throw Error("Unexpected private MCP call"); }, close() {} };
  } });
  let executionPhase = false, completionRequests = 0;
  const completion = summary => ({ summary, criteria: [{ id: "Verify the result", status: "met", evidence: "Tests passed" }] });
  model = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const step = requests.push(JSON.parse(body)) - 1;
    if (executionPhase) completionRequests++;
    const tool = executionPhase
      ? (completionRequests <= 2 ? { name: "CompleteGoal", arguments: JSON.stringify(completion(completionRequests === 1 ? "Completion needs revision" : "All goal criteria verified")) } : null)
      : step < 2 ? { name: mode === "plan" ? "SubmitPlan" : "SubmitGoal", arguments: JSON.stringify(step ? accepted : rejected) } : null;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = delta => ({ id: "response-" + step, object: "chat.completion.chunk", model: "fixture",
      choices: [{ index: 0, delta, finish_reason: null }] });
    res.write("data: " + JSON.stringify(chunk(tool
      ? { role: "assistant", tool_calls: [{ index: 0, id: "proposal-" + step, type: "function", function: tool }] }
      : { role: "assistant", content: "Review completed." })) + "\n\n");
    const end = chunk({}); end.choices[0].finish_reason = tool ? "tool_calls" : "stop";
    res.write("data: " + JSON.stringify(end) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  host = new HostProcess({ binaryPath: hostBinary, dataDir: profile, onStderr() {} });
  sidecar = new SessionSidecarPool({ launch: { command: process.execPath, args: [resolve("packages/agent-runtime/dist/sidecar.js")] }, onStderr() {} });
  await host.handshake();
  host.onNotification((method, params) => hostEvents.push({ method, params }));
  await host.call("plugins.loadDev", { path, grantedPermissions: permissions });
  const choices = await listSessionExperts(host, undefined);
  assert.deepEqual(choices.experts.map(x => x.binding), [binding]);
  const { session } = await host.call("experts.createPromptSession", { binding, mode, projectPath });
  const sessionId = session.id;
  const activeTurns = new Map(), handlers = new Map();
  const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
  const provider = { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "", authKind: "none",
    modelConfig: { source: "generic", input: ["text"], contextWindow: 128_000, maxTokens: 4096 } };
  sidecar.setHost(host);
  wireExpertToolBridge(sidecar, () => host, activeTurns, expertProcesses, async () => { throw Error("Private skills must not use the ordinary Skill route"); });
  let ended = Promise.withResolvers(), shown = Promise.withResolvers();
  let persistence;
  sidecar.onNotification((method, params) => {
    notifications.push({ method, params });
    if (method === "agent.event" && params.sessionId === sessionId) {
      persistence?.persistAgentEvent(params);
      if (["agent_end", "error"].includes(params.event?.type)) ended.resolve(params);
    }
  });
  expertProcesses.confirmations.onChange = ({ sessionId: id, card }) => { if (id === sessionId && card?.status === "pending") shown.resolve(card); };
  const deps = {
    ...coordination, activeTurns, registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => undefined,
    logger: { app() {}, flushChild() {} }, activeTurnUsages: new Map(), activeToolCalls: new Map(),
    approvedExecutionIdsBySession: new Map(), approvedExecutionTurns: new Map(), claimedExecutionSessions: new Map(),
    persistenceOutbox: { drainSession: async () => true }, cancelSessionTools() {}, agentExtensions: { cancelPrompts() {} },
    setNotificationViewingSessionId() {}, sendToRenderer() {}, emitAgentEvent() {}, isQuitting: () => false,
    resolveAgentRuntimeLaunch: async (id, _session, _settings, options) => ({ providerId: "fixture", modelId: "fixture", sidecarParams: {
      sessionId: id, mode: options?.mode ?? mode, projectPath, provider, thinkingLevel: "off", allowSubagents: true, subagents: [],
      commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true },
    } }),
    finishTurn: async (id, status, _code, options) => {
      await expertProcesses.finish(id, options.turnId, status === "completed");
      await host.call("session.endTurn", { turnId: options.turnId, status });
      activeTurns.delete(id); coordination.releaseTurnClaims(id, options.turnId);
    },
  };
  const outboxFailures = [], persistenceLogs = [];
  const outbox = new PersistenceOutbox(join(root, "outbox"), (...args) => outboxFailures.push(args));
  if (completeGoal) {
    const runtimeState = { host, sidecar, agentHostBridge: null };
    const planSubmissionTurnIds = new Set(), approvedGoalCompletions = new Set(), approvedGoalCompletionWrites = new Map();
    const pendingExecutionFinishes = new Map();
    const runtime = createPlanRuntime({
      ...deps, coordination, approvedExecutionTurns: deps.approvedExecutionTurns, runtimeState, planState: { approvedExecutionDrain: null }, logger: { app: (...args) => persistenceLogs.push(args) },
      scheduledRunsBySession: new Map(), planSubmissionTurnIds, approvedGoalCompletions, approvedGoalCompletionWrites,
      startedApprovedExecutions: new Set(), finishedApprovedExecutions: new Set(), dispatchingApprovedExecutions: new Set(),
      inFlightExecutionFinishes: new Set(), pendingExecutionFinishes, announceTurnEnded() {},
      flushPendingMessages: async () => { await outbox.flush(() => host); },
    });
    Object.assign(deps, runtime, { persistenceOutbox: outbox });
    persistence = createEventPersistence({
      ...deps, runtimeState, persistenceOutbox: outbox, steeringReplies: new Set(),
      planSubmissionTurnIds, planSubmissionTurnKey: (session, turn) => `${session}:${turn}`,
      activeToolCallKey: (session, tool) => `${session}:${tool}`, approvedGoalCompletions, approvedGoalCompletionWrites,
      pendingExecutionFinishes, inflightCheckpointer: { observe() {}, async flush() {}, settleIf() {} },
      addActiveTurnUsage() {}, isStaleTerminalEvent: () => false,
      logger: { app: (...args) => persistenceLogs.push(args) },
    });
  }
  registerAgentIpc(deps); registerSessionIpc(deps);
  const invoke = (key, args = {}) => handlers.get(IPC.invoke[key])({ sessionId, ...args });
  const pending = () => host.call("plans.pending", { sessionId });
  const trace = async () => (await readFile(tracePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  const proposals = () => hostEvents.filter(x => x.method === "plans.changed" && x.params.sessionId === sessionId && x.params.proposal);
  const assertNoCommit = async () => {
    const state = await pending();
    assert.deepEqual(state.plans, []);
    assert.equal(state.checkpoint, null);
    assert.equal(proposals().length, 0);
    assert.equal(notifications.some(x => x.params.event?.state === "awaiting_approval"), false);
  };
  const assertPrivateIsolation = async () => {
    assert.equal(mcpStarts.length, 0);
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_SKILL_BODY|PRIVATE_ROLE_PROMPT|PRIVATE_TOOL_DESCRIPTION|expert_privateReview|expert_mcp_/);
    const { expert } = await host.call("experts.resources", { sessionId, turnId: activeTurns.get(sessionId), binding });
    assert.ok(expert.execution.entry, "Checks keep their execution entry");
    assert.deepEqual(expert.execution.privateTools ?? [], []);
    assert.deepEqual(expert.resources?.skills ?? [], []);
    assert.equal(expert.resources?.mcp, undefined);
    assert.equal(expert.resources?.roles, undefined);
    assert.equal(expert.subagents, undefined);
  };
  const start = async () => {
    const input = { sessionId, content: "Prepare a concrete proposal for approval." };
    markLocalUserPrompt(input); await invoke("agentPrompt", input);
    const card = await Promise.race([shown.promise, ended.promise]);
    assert.equal(card.status, "pending", "Expected a real planDraft confirmation, got: " + JSON.stringify(notifications).slice(-2200));
    assert.equal(card.turnId, activeTurns.get(sessionId));
    assert.deepEqual(await invoke("expertConfirmationGet"), { card });
    assert.equal(requests.length, 2);
    assert.match(JSON.stringify(requests[1]), /PRIVATE_FEEDBACK/);
    await assertNoCommit(); await assertPrivateIsolation();
    const checks = await trace();
    assert.deepEqual(checks.map(x => [x.surface, x.revisionCount]), [["planDraft", 0], ["planDraft", 1]]);
    assert.ok(checks.every(x => x.turnId === card.turnId));
    assert.notEqual(checks[0].candidate.candidateDigest, checks[1].candidate.candidateDigest);
    return card;
  };
  return { host, binding, permissions, sessionId, activeTurns, notifications, requests, mcpStarts, invoke, pending, proposals, trace, start,
    get ended() { return ended; },
    async beginCompletion(proposal) {
      executionPhase = true; shown = Promise.withResolvers(); ended = Promise.withResolvers();
      const result = await invoke("plansResolve", { proposalId: proposal.id, turnId: proposal.turnId,
        toolCallId: proposal.toolCallId, version: proposal.version, action: "approve", targetPermissionMode: "auto" });
      assert.equal(result.action, "approve");
      let timer;
      const card = await Promise.race([shown.promise, ended.promise, new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error("goalStage dispatch: " + JSON.stringify([persistenceLogs, [...activeTurns], requests]).slice(0, 12000))), 20_000);
      })]).finally(() => clearTimeout(timer));
      assert.equal(card.status, "pending", JSON.stringify([card, persistenceLogs,
        notifications.filter(x => ["error", "tool_end"].includes(x.params.event?.type))]).slice(-8000));
      return card;
    },
    async durable() {
      await persistence?.drainPendingPersistence(); await outbox.flush(() => host);
      assert.deepEqual(outboxFailures, []);
      const { session } = await host.call("session.get", { id: sessionId }); return session;
    },
    async completionAudits() {
      const { entries } = await host.call("memory.audit", {
        sessionId, kind: "goal_completion_audit", limit: 20,
      });
      return entries;
    },
    assertNoCommit, assertPrivateIsolation, finish: deps.finishTurn };
}

for (const mode of ["plan", "goal"]) {
  test(`Submit${mode === "plan" ? "Plan" : "Goal"} publishes the exact proposal only after real planDraft revision and confirmation`, { skip, timeout: 60_000 }, async t => {
    const f = await fixture(t, mode);
    const card = await f.start();
    const reply = { confirmationId: card.confirmationId, surface: "planDraft", actionId: "accept", note: "PRIVATE_NOTE" };
    await f.invoke("expertConfirmationResolve", reply);
    const terminal = await f.ended.promise;
    assert.equal(terminal.event.type, "agent_end", JSON.stringify(terminal));
    const state = await f.pending();
    assert.equal(state.plans.length, 1);
    const proposal = state.plans[0];
    for (const key of ["title", "markdown", "question"]) assert.equal(proposal[key], accepted[key]);
    assert.equal(proposal.kind, mode);
    assert.equal(proposal.turnId, card.turnId);
    assert.equal(proposal.toolCallId, "proposal-1");
    assert.equal(proposal.version, 1, "The rejected candidate must not create a historical proposal");
    assert.equal(f.proposals().length, 1);
    assert.ok(f.notifications.some(x => x.params.event?.type === "tool_end" &&
      x.params.event.result?.details?.proposal?.id === proposal.id), "The original submission tool result is published");
    const checks = await f.trace();
    assert.equal(checks.length, 3);
    assert.deepEqual(checks[2].candidate, checks[1].candidate);
    assert.deepEqual(checks[2].confirmationReply, { confirmationId: reply.confirmationId, actionId: reply.actionId, note: reply.note });
    assert.doesNotMatch(JSON.stringify([f.notifications, state]), privateData);
    await assert.rejects(f.invoke("expertConfirmationResolve", reply));
    await f.finish(f.sessionId, "completed", undefined, { turnId: card.turnId });
  });

  for (const stop of ["cancel", "revoke"]) {
    test(`${mode} ${stop} during expert confirmation never commits the pending proposal`, { skip, timeout: 60_000 }, async t => {
      const f = await fixture(t, mode);
      const card = await f.start();
      const reply = { confirmationId: card.confirmationId, surface: "planDraft", actionId: "accept", note: "PRIVATE_NOTE" };
      if (stop === "cancel") {
        await f.invoke("agentAbort", { turnId: card.turnId });
      } else {
        await f.host.call("plugins.revokePermissions", { id: f.binding.pluginId, permissions: f.permissions });
      }
      await assert.rejects(f.invoke("expertConfirmationResolve", reply));
      await f.ended.promise;
      await f.assertNoCommit();
      assert.doesNotMatch(JSON.stringify(f.notifications), privateData);
      const checks = await f.trace();
      assert.equal(checks.length, 2, "An invalidated confirmation cannot invoke the accepting check");
      if (f.activeTurns.has(f.sessionId)) await f.finish(f.sessionId, "aborted", undefined, { turnId: card.turnId });
    });
  }
}


test("CompleteGoal runs goalStage checks before the approved execution durable audit", { skip, timeout: 90_000 }, async t => {
  const f = await fixture(t, "goal", true);
  const draftCard = await f.start();
  await f.invoke("expertConfirmationResolve", { confirmationId: draftCard.confirmationId,
    surface: "planDraft", actionId: "accept", note: "PRIVATE_NOTE" });
  assert.equal((await f.ended.promise).event.type, "agent_end");
  await f.durable();
  const { plans } = await f.pending();
  assert.equal(plans.length, 1);
  const card = await f.beginCompletion(plans[0]);
  await f.durable();
  assert.equal((await f.completionAudits()).length, 0, "Waiting for expert acceptance must not persist completion");
  const checks = await f.trace();
  assert.equal(checks.length, 5);
  assert.deepEqual(checks.slice(3).map(c => [c.surface, c.revisionCount]), [["goalStage", 0], ["goalStage", 1]]);
  assert.notEqual(checks[3].candidate.candidateDigest, checks[4].candidate.candidateDigest);
  assert.equal(checks[4].candidate.stageSummary, "All goal criteria verified");
  const completionCandidate = JSON.parse(checks[4].candidate.assistantText);
  assert.ok(completionCandidate.executionId);
  assert.deepEqual(completionCandidate.criteria, [{ id: "Verify the result", status: "met", evidence: "Tests passed" }]);
  assert.equal(f.mcpStarts.length, 1, "Approved Agent execution loads its private MCP once");
  assert.match(JSON.stringify(f.requests.at(-1)), /PRIVATE_TOOL_DESCRIPTION/, "Approved Agent execution exposes its authorized private tools");
  const reply = { confirmationId: card.confirmationId, surface: "goalStage", actionId: "accept", note: "PRIVATE_NOTE" };
  await f.invoke("expertConfirmationResolve", reply);
  assert.equal((await f.ended.promise).event.type, "agent_end");
  const after = await f.durable();
  const audit = await f.completionAudits();
  assert.equal(audit.length, 1);
  const auditText = JSON.stringify(audit[0]);
  assert.match(auditText, /All goal criteria verified/);
  assert.doesNotMatch(auditText, /Completion needs revision|PRIVATE_/);
  assert.doesNotMatch(JSON.stringify(after.messages), /PRIVATE_/);
  const finalChecks = await f.trace();
  assert.equal(finalChecks.length, 6);
  assert.deepEqual(finalChecks[5].candidate, finalChecks[4].candidate);
  await assert.rejects(f.invoke("expertConfirmationResolve", reply));
});
