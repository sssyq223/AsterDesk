import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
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
const { expertMcpClient } = await import("../electron/main/runtime/expert-mcp.ts");
const { markLocalUserPrompt } = await import("../electron/main/runtime/subagent-continuations.ts");
const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");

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
  assert.match(queued, /ROLE_AUDIT_FINISHED/);
  assert.doesNotMatch(JSON.stringify([queued, checkpoints]), /Private review body|CHILD_ONLY_AUDIT_INSTRUCTIONS|private MCP success/);
  await persistenceOutbox.flush(() => host);
  assert.equal(persistenceOutbox.size(), 0);
  const { session } = await host.call("session.get", { id: sessionId });
  assert.match(JSON.stringify(session.messages), /ROLE_AUDIT_FINISHED/);
  assert.doesNotMatch(JSON.stringify(session.messages), /Private review body|CHILD_ONLY_AUDIT_INSTRUCTIONS|private MCP success/);
  assert.deepEqual(failures, []);
}

test("select, create and delegate to a role through real host, Main, Task and private MCP", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST, timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "expert-role-flow-"));
  const path = join(root, "package");
  await mkdir(path);
  const secret = "fixture-private-setting";
  const binding = { pluginId: "demo.role-flow", expertId: "review", boundVersion: "v1" };
  const permissions = ["agent.expert"];
  const server = { id: "local", transport: "stdio", command: "node", args: ["peer.mjs"], env: { PRIVATE: { setting: "token" } } };
  await writeFile(join(path, "index.js"), "throw Error('resident must not start');");
  await writeFile(join(path, "review.md"), "---\nname: Private Review\ndescription: Check a private resource\n---\nPrivate review body.\n");
  await writeFile(join(path, "peer.mjs"), `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', line => {
      const m = JSON.parse(line); if (!m.id) return;
      const result = m.method === 'initialize' ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } }
        : m.method === 'tools/list' ? { tools: [{ name: 'lookup', description: 'Private lookup', inputSchema: { type: 'object', properties: {} } }] }
        : { content: [{ type: 'text', text: process.env.PRIVATE === '${secret}' ? 'private MCP success' : 'missing setting' }] };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
    });
  `);
  await writeFile(join(path, "manifest.json"), JSON.stringify({ id: binding.pluginId, name: "Resource flow", schemaVersion: 1,
    version: "1.0.0", main: "index.js", permissions, contributes: {
      settings: [{ key: "token", type: "string", title: "Token", default: secret }],
      experts: [{ id: "review", label: "Review", latest: "v1", versions: { v1: { skills: ["review.md"], privateMcpServers: [server],
        roles: { main: {}, auditor: { skills: ["review.md"], mcp: ["local"] } },
        subagents: { inheritGlobal: false, local: [{ name: "auditor", description: "Private audit", prompt: "CHILD_ONLY_AUDIT_INSTRUCTIONS", builtinTools: [] }] } } } }],
    } }));
  const requests = [], approvals = [], audits = [], notifications = [];
  let count = 0, parentCount = 0, childCount = 0;
  const parents = [], children = [];
  const model = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body); requests.push(request);
    const step = count++;
    const child = JSON.stringify(request.messages.filter(m => m.role === "system")).includes("CHILD_ONLY_AUDIT_INSTRUCTIONS");
    (child ? children : parents).push(request);
    const index = child ? childCount++ : parentCount++;
    const tool = child
      ? index === 0 ? { name: "Skill", arguments: JSON.stringify({ id: "expert:0", expertInvocationId: "forged-main" }) }
        : index === 1 ? { name: "expert_mcp_0_0", arguments: "{}" } : null
      : index === 0 ? { name: "Task", arguments: JSON.stringify({ agent: "auditor", task: "Read your private Skill and call your MCP tool.", role: "main" }) }
        : index === 1 ? { name: "TaskWait", arguments: JSON.stringify({ mode: "all" }) } : null;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ id: "response-" + step, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0,
      delta: tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call-" + step, type: "function", function: tool }] }
        : { role: "assistant", content: child ? "ROLE_AUDIT_FINISHED" : "Completed private review." }, finish_reason: null }] }) + "\n\n");
    res.write("data: " + JSON.stringify({ id: "response-" + step, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] }) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1"); await once(model, "listening");
  const host = new HostProcess({ binaryPath: process.env.ASTERDESK_PROFILE_TEST_HOST, dataDir: join(root, "profile"), onStderr() {} });
  const sidecar = new SessionSidecarPool({ launch: { command: process.execPath, args: [resolve("packages/agent-runtime/dist/sidecar.js")] }, onStderr() {} });
  t.after(async () => { await sidecar.dispose(); await expertProcesses.releaseAll(); await host.dispose(); model.closeAllConnections(); await new Promise(r => model.close(r)); await rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  await host.handshake();
  host.onNotification((method, params) => {
    if (method === "permissions.request") {
      approvals.push(params);
      void host.call("permissions.resolve", { requestId: params.requestId, decision: "allow-once" });
    }
  });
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
  expertProcesses.configureResources({ openMcp: async (binding, config, server) => expertMcpClient(binding, config, server, config.settingsDefaults, { audit: e => audits.push(e) }) });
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
  const input = { sessionId: session.id, content: "Delegate the audit to auditor and wait for its result." };
  markLocalUserPrompt(input);
  const ended = Promise.withResolvers();
  sidecar.onNotification((method, envelope) => { if (method === "agent.event" && envelope.event?.type === "agent_end") ended.resolve(envelope); });
  await handlers.get(IPC.invoke.agentPrompt)(input);
  await ended.promise;
  assert.equal(children.length, 3, JSON.stringify(notifications));
  assert.equal(parents.length, 3);
  assert.deepEqual(children[0].tools.map(t => t.function.name).sort(), ["Skill", "expert_mcp_0_0"]);
  assert.match(JSON.stringify(children[0]), /Private Review/);
  assert.match(JSON.stringify(children[1]), /Private review body/);
  assert.match(JSON.stringify(children[2]), /private MCP success/);
  assert.match(JSON.stringify(parents[2]), /ROLE_AUDIT_FINISHED/);
  assert.doesNotMatch(JSON.stringify(parents), /CHILD_ONLY_AUDIT_INSTRUCTIONS|Private Review|Private review body|expert_mcp_0_0/);
  const taskStart = notifications.find(n => n.params.event?.type === "tool_start" && n.params.event.toolName === "Task");
  assert.ok(taskStart, "the main agent must launch Task");
  assert.doesNotMatch(JSON.stringify(notifications), /Private review body|CHILD_ONLY_AUDIT_INSTRUCTIONS/,
    "private role context must never reach the persistence event stream");
  await verifyPrivatePersistence(root, host, session.id, notifications);
  assert.ok(notifications.some(n => n.params.event?.type === "tool_end" &&
    n.params.event.toolCallId === taskStart.params.event.toolCallId && !n.params.event.isError));
  assert.equal(approvals.length, 1, "MCP must traverse actual host approval without an entry");
  assert.ok(audits.some(e => e.api === "expert.mcp.connect"));
  assert.ok(audits.some(e => e.api === "expert.mcp.call"));
  assert.doesNotMatch(JSON.stringify([requests, notifications, audits]), /fixture-private-setting|settingsDefaults|rootPath|peer\.mjs/);
  const turnId = activeTurns.get(session.id);
  await expertProcesses.finish(session.id, turnId, true);
  await assert.rejects(expertProcesses.readSkill(host, session.id, turnId, { id: "expert:0", expertInvocationId: "stale" }));
  await host.call("session.endTurn", { turnId, status: "completed" });
  activeTurns.delete(session.id);
  coordination.releaseTurnClaims(session.id, turnId);
  await host.call("plugins.revokePermissions", { id: binding.pluginId, permissions });
  await assert.rejects(handlers.get(IPC.invoke.agentPrompt)(input), { errorCode: "EXPERT_UNAVAILABLE" });
});
