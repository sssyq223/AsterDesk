import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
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

test("select, create and first send load no-entry Skills/MCP through real host, Main and runtime", {
  skip: !process.env.ASTERDESK_PROFILE_TEST_HOST, timeout: 60_000,
}, async t => {
  const root = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "expert-resource-flow-"));
  const path = join(root, "package");
  await mkdir(path);
  const secret = "fixture-private-setting";
  const binding = { pluginId: "demo.resource-flow", expertId: "review", boundVersion: "v1" };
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
      experts: [{ id: "review", label: "Review", latest: "v1", versions: { v1: { skills: ["review.md"], privateMcpServers: [server] } } }],
    } }));
  const requests = [], approvals = [], audits = [], notifications = [];
  let count = 0;
  const model = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body); requests.push(request);
    const step = count++;
    const tool = step === 0 ? { name: "Skill", arguments: JSON.stringify({ id: "expert:0" }) }
      : step === 1 ? { name: "expert_mcp_0_0", arguments: "{}" } : null;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("data: " + JSON.stringify({ id: "response-" + step, object: "chat.completion.chunk", model: "fixture", choices: [{ index: 0,
      delta: tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call-" + step, type: "function", function: tool }] }
        : { role: "assistant", content: "Completed private review." }, finish_reason: null }] }) + "\n\n");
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
    resolveAgentRuntimeLaunch: async sessionId => ({ providerId: "fixture", modelId: "fixture", sidecarParams: { sessionId, mode: "agent", provider, thinkingLevel: "off", commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true }, allowSubagents: false } }),
    finishTurn: async (sessionId, status, _code, options) => {
      await expertProcesses.finish(sessionId, options.turnId, status === "completed");
      await host.call("session.endTurn", { turnId: options.turnId, status }); activeTurns.delete(sessionId);
    },
  };
  registerAgentIpc(deps);
  const input = { sessionId: session.id, content: "Read the private review Skill, then call the private MCP lookup." };
  markLocalUserPrompt(input);
  const ended = Promise.withResolvers();
  sidecar.onNotification((method, envelope) => { if (method === "agent.event" && envelope.event?.type === "agent_end") ended.resolve(envelope); });
  await handlers.get(IPC.invoke.agentPrompt)(input);
  await ended.promise;
  assert.equal(requests.length, 3, JSON.stringify(notifications));
  assert.match(JSON.stringify(requests[0]), /Private Review/);
  assert.match(JSON.stringify(requests[1]), /Private review body/);
  assert.match(JSON.stringify(requests[2]), /private MCP success/);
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
