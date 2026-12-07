import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "helpers", "ts-import-hooks.mjs")));

const { createAgentHostBridge } = await import("../../electron/main/agent-host-bridge.ts");
const { startLanRemoteServer } = await import("../../electron/main/lan-remote-server.ts");
const { IPC } = await import("@asterdesk/shared");

const dataDir = await mkdtemp(join(tmpdir(), "asterdesk-lan-browser-"));
const fixtureImage=join(dataDir,'preview.png');
await writeFile(fixtureImage,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZkAAAAASUVORK5CYII=','base64'));
const {readOpenableImage}=await import('@asterdesk/host-runtime');
const projects = [
  { id: 1, path: "C:\\work\\asterdesk", name: "AsterDesk" },
  { id: 2, path: "C:\\work\\website", name: "官网" },
];
const sessions = [
  {
    id: "browser-test-session",
    title: "手机端布局与历史对话预览",
    projectPath: projects[0].path,
    mode: "agent",
    permissionMode: "ask",
    providerId: "openai",
    modelId: "gpt-test",
    thinkingLevel: "medium",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(3).toISOString(),
    messages: [
      { id: "u1", role: "user", content: "帮我检查一下今天的项目进度。", createdAt: new Date(0).toISOString(), status: "complete" },
      { id: "internal", role: "assistant", content: "<multi_agent_mode>internal instruction</multi_agent_mode>", createdAt: new Date(1).toISOString(), status: "complete" },
      { id: "tool1", role: "tool", content: "读取完成", toolName: "Read", toolCallId: "tool1", toolStatus: "success", toolArgs: { path: "README.md" }, toolResult: "42 lines", createdAt: new Date(2).toISOString(), status: "complete" },
      { id: "a1", role: "assistant", content: "**已完成**局域网配对：\n\n- 设备去重\n- 数据库兼容修复\n\n```text\n手机端 Markdown 预览\n```", providerId: "openai", modelId: "gpt-test", usage: { inputTokens: 22000, outputTokens: 1800, cacheReadTokens: 4000, cacheWriteTokens: 0, reasoningTokens: 1200, totalTokens: 29000 }, createdAt: new Date(3).toISOString(), status: "complete" },
    ],
  },
  {
    id: "website-session",
    title: "官网首页调整",
    projectPath: projects[1].path,
    mode: "agent",
    permissionMode: "ask",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(2).toISOString(),
    messages: [],
  },
];
sessions[1].messages.push({id:'preview-image-message',role:'user',content:'图片预览测试',status:'complete',createdAt:new Date(0).toISOString(),attachments:[{kind:'image',ref:fixtureImage,name:'preview.png',mimeType:'image/png'}]});
// Optional isolated browser acceptance scenario; never accesses user data or real models.
const collaborationScenario = process.env.ASTERDESK_LAN_BROWSER_SCENARIO === "collaboration";
const latencyScenario = process.env.ASTERDESK_LAN_BROWSER_SCENARIO === "latency";
const recoveryScenario = process.env.ASTERDESK_LAN_BROWSER_SCENARIO === "recovery" || latencyScenario;
let releaseCreation;
let holdCreation = false;
let fixtureCreateCount = 0;
let fixturePromptCount = 0;
if (latencyScenario) {
  sessions[0].messages = Array.from({length: 80}, (_, index) => ({
    id: `history-${index}`, role: index % 2 ? "assistant" : "user", status: "complete",
    createdAt: new Date(index * 1000).toISOString(),
    content: index % 2 ? "**Historical response**\n\n" + "A stable paragraph with `code` and details.\n\n".repeat(6) : `Historical request ${index}`,
  }));
}
const scenarioRuns = new Map();
const collaborationOrigin = { kind: "completion", sourceSessionId: "website-session", sourceTitle: "独立评审", messageId: "fixture-callback", replyToMessageId: "fixture-task" };
if (collaborationScenario) {
  sessions[0].title = "跨端协作与确认测试";
  sessions[1].title = "独立评审";
  sessions[0].messages.push({ id: "fixture-callback", role: "user", status: "complete", createdAt: new Date().toISOString(), sessionMessage: collaborationOrigin, content: JSON.stringify({ sessionId: "website-session", messageId: "fixture-task", status: "completed", result: "评审通过：消息来源和完成报告已同步。", error: null }) });
}
function scenarioEvent(run, event) {
  if (event.type === "message_end") sessions.find(session => session.id === run.sessionId)?.messages.push(event.message);
  bridge.ingest({ sessionId: run.sessionId, turnId: run.turnId, ts: Date.now(), event });
}
function finishScenario(run, content) {
  const message = { id: `result-${run.turnId}`, role: "assistant", content, createdAt: new Date().toISOString(), status: "complete" };
  scenarioEvent(run, { type: "message_start", message });
  scenarioEvent(run, { type: "message_end", message });
  scenarioEvent(run, { type: "agent_end", messageIds: [message.id] });
}
const fixtureQueue = [];
const host = {
  async call(method, params = {}) {
    if (method === "providers.list") return { providers: [{ id: "openai", name: "OpenAI", enabled: true, authKind: "none", defaultModelId: "gpt-test", supportsReasoning: true, supportsVision: true, supportedThinkingLevels: ["off", "medium", "high"], models: [{ id: "gpt-test", alias: "GPT Test", contextWindow: 128000, maxTokens: 4096, thinkingLevels: ["off", "medium", "high"], defaultThinkingLevel: "medium", supportsImages: true }] }] };
    if (method === "settings.get") return { defaultProviderId: "openai", defaultModelId: "gpt-test" };
    if (method === "session.list") return { sessions };
    if (method === "projects.list") return { projects };
    if (method === "session.get") return { session: sessions.find((item) => item.id === params.id) ?? null };
    if (method === "session.getContext") return { contextTokens: null };
    if (method === "session.create") {
      fixtureCreateCount++;
      if (holdCreation) {
        holdCreation = false;
        if (await new Promise(resolve => { releaseCreation = resolve; })) throw new Error("Fixture creation failed");
      }
      const created = { id: `mobile-${sessions.length}`, title: params.title ?? "", projectPath: params.projectPath, mode: params.mode ?? "agent", permissionMode: "ask", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [] };
      sessions.push(created);
      return { session: created };
    }
    if (method === "session.configure") {
      const current = sessions.find((item) => item.id === params.id);
      if (current) Object.assign(current, params);
      return { session: current };
    }
    if (method === "session.delete") {
      const index = sessions.findIndex((item) => item.id === params.id);
      if (index >= 0) sessions.splice(index, 1);
      return { ok: true };
    }
    if (method === "session.queueList") return {entries: fixtureQueue};
    if (method === "session.queuePush") { fixtureQueue.push({...params,createdAt:new Date().toISOString(),position:fixtureQueue.length+1});return {}; }
    if (method === "session.queueEditText") {const entry=fixtureQueue.find(item=>item.id===params.id);if(entry)entry.content=params.content;return {updated:Boolean(entry)};}
    if (method === "session.queueRemove") {const index=fixtureQueue.findIndex(item=>item.id===params.id);if(index>=0)fixtureQueue.splice(index,1);return {removed:index>=0};}
    if (method === "session.queueReorder") {
      const index=fixtureQueue.findIndex(item=>item.id===params.id);if(index<0)return {moved:false};
      const direction=params.direction;
      if(typeof direction==='object') {const target=fixtureQueue.findIndex(item=>item.id===direction.targetId&&item.sessionId===direction.sessionId);if(target<0)return {moved:false};const [entry]=fixtureQueue.splice(index,1),at=fixtureQueue.findIndex(item=>item.id===direction.targetId);fixtureQueue.splice(at+(direction.placement==='after'?1:0),0,entry);}
      else {const target=index+(direction==='up'?-1:1);if(target<0||target>=fixtureQueue.length)return {moved:false};[fixtureQueue[index],fixtureQueue[target]]=[fixtureQueue[target],fixtureQueue[index]];}
      fixtureQueue.forEach((entry,position)=>entry.position=position+1);return {moved:true};
    }
    if (method === "session.queuePrioritize") return {};
    if (method === "permissions.pending") return { requests: [] };
    throw new Error(`unexpected host call: ${method}`);
  },
};
let bridge;
bridge = createAgentHostBridge({
  channels: IPC.invoke,
  getHost: () => host,
  isSessionBusy: () => false,
  log: () => undefined,
  invoke: async (channel, args) => {
    if(channel===IPC.invoke.fsReadImageDataUrl)return readOpenableImage(args[0].ref,dataDir,[dataDir],args[0].mimeType);
    if (collaborationScenario && channel === IPC.invoke.toolResolvePermission) {
      const run = scenarioRuns.get(args[0].requestId);
      if (!run) throw new Error("unknown fixture approval");
      if (args[0].decision === "deny") setTimeout(() => finishScenario(run, "已拒绝，未执行操作。"), 50);
      else setTimeout(() => scenarioEvent(run, { type: "asktool_request", request: { requestId: `input-${run.turnId}`, sessionId: run.sessionId, toolCallId: "fixture-input", questions: [{ question: "评审后如何继续？", options: ["继续开发", "只汇报"], multiSelect: true }] } }), 50);
      scenarioRuns.set(`input-${run.turnId}`, run);
      return { accepted: true };
    }
    if (collaborationScenario && channel === IPC.invoke.askToolResolve) {
      const run = scenarioRuns.get(args[0].requestId);
      if (!run) throw new Error("unknown fixture input");
      setTimeout(() => finishScenario(run, "已收到手机确认并继续执行。回答：" + JSON.stringify(args[0].answers)), 50);
      return { accepted: true };
    }
    if (channel === IPC.invoke.agentCompact) return { accepted: true };
    if (channel === IPC.invoke.promptEnhance) return { enhancedDraft: `请清晰、具体地完成以下任务：${args[0]?.draft ?? ""}` };
    if (channel === IPC.invoke.projectRemove) {
      const path = args[0]?.path;
      const projectIndex = projects.findIndex((item) => item.path === path);
      if (projectIndex < 0) return { removed: false, sessionsRemoved: 0 };
      projects.splice(projectIndex, 1);
      const before = sessions.length;
      for (let index = sessions.length - 1; index >= 0; index -= 1) {
        if (sessions[index].projectPath === path) sessions.splice(index, 1);
      }
      return { removed: true, sessionsRemoved: before - sessions.length };
    }
    if (channel !== IPC.invoke.agentPrompt) return {};
    fixturePromptCount++;
    const sessionId = args[0].sessionId;
    const turnId = collaborationScenario || recoveryScenario ? `rt_browser_${Date.now()}` : "rt_browser";
    if (collaborationScenario) {
      const run = { sessionId, turnId };
      const requestId = `approval-${turnId}`;
      scenarioRuns.set(requestId, run);
      setTimeout(() => {
        scenarioEvent(run, { type: "agent_start" });
        scenarioEvent(run, { type: "tool_permission_request", request: { requestId, sessionId, toolCallId: "fixture-permission", toolName: "Review", argsPreview: { task: "隔离协作测试" }, risk: "low", reason: "确认后继续测试，无文件操作" } });
      }, 100);
      return { accepted: true, turnId };
    }
    const assistant = { id: `live-${Date.now()}`, role: "assistant", content: "", createdAt: new Date().toISOString(), status: "streaming" };
    if (recoveryScenario) {
      const run = { sessionId, turnId, assistant };
      scenarioRuns.set("recovery", run);
      // Cross the real bridge before returning admission, including the fast-provider race.
      scenarioEvent(run, { type: "agent_start" });
      scenarioEvent(run, { type: "message_start", message: assistant });
      scenarioEvent(run, { type: "message_update", message: assistant, deltaText: "即时回复", stream: "delta" });
      return { accepted: true, turnId };
    }
    const events = [
      { delay: 120, event: { type: "agent_start" } },
      { delay: 260, event: { type: "message_start", message: assistant } },
      { delay: 520, event: { type: "message_update", message: assistant, deltaText: "正在分析项目，", stream: "delta" } },
      { delay: 780, event: { type: "tool_start", toolCallId: "live-tool", toolName: "Read", args: { path: "package.json" } } },
      { delay: 1_100, event: { type: "tool_update", toolCallId: "live-tool", partialResult: "读取中…" } },
      { delay: 1_420, event: { type: "tool_end", toolCallId: "live-tool", result: "读取完成" } },
      { delay: 1_680, event: { type: "message_update", message: assistant, deltaText: "已经读取关键配置。", stream: "delta" } },
      { delay: 1_940, event: { type: "message_end", message: { ...assistant, content: "正在分析项目，已经读取关键配置。", providerId: "openai", modelId: "gpt-test", usage: { inputTokens: 24000, outputTokens: 1400, cacheReadTokens: 3000, cacheWriteTokens: 0, reasoningTokens: 600, totalTokens: 29000 }, status: "complete", responseDurationMs: 1_820 } } },
      { delay: 2_050, event: { type: "agent_end", messageIds: [assistant.id] } },
    ];
    for (const item of events) {
      setTimeout(() => bridge.ingest({ sessionId, turnId, ts: Date.now(), event: item.event }), item.delay);
    }
    return { accepted: true, turnId };
  },
});

const { configureSidebarSnapshot, publishSidebarSnapshot } = await import("../../electron/main/sidebar-snapshot.ts");
configureSidebarSnapshot(dataDir);
const sidebarView = { version: 1, pinned: ["website-session"], projects: [{ key: projects[0].path, name: "AsterDesk", pinned: false, sessionIds: ["browser-test-session"] }], sessions: [] };
await publishSidebarSnapshot(sidebarView);
// Only this isolated fixture exposes a process IPC command to mimic desktop view changes.
process.on("message", async message => {
  if (message?.type !== "sidebar-update") return;
  await publishSidebarSnapshot(message.snapshot);
  process.send?.({ type: "sidebar-updated" });
});
process.env.ASTERDESK_LAN_REMOTE_HOST = "127.0.0.1";
process.env.ASTERDESK_LAN_REMOTE_PORT = "0";
let app = await startLanRemoteServer({ dataDir, bridge, log: () => undefined });
const manualPairing = await app.issuePairing({ pairingLifetimeMs: 10 * 60_000, deviceLifetimeMs: 10 * 60_000 });
process.stdout.write(`${JSON.stringify({ url: manualPairing.url, manualToken: manualPairing.token, manualCode: manualPairing.code, port: app.address.port })}\n`);

// Fixture-only controls stand in for the desktop Settings and provider boundary.
process.on("message", async message => {
  if (!recoveryScenario || !message?.requestId) return;
  try {
    let result;
    if (message.type === "hold-next-create") {
      holdCreation = true; result = { held: true };
    } else if (message.type === "creation-state") {
      result = { pending: Boolean(releaseCreation), creates: fixtureCreateCount, prompts: fixturePromptCount };
    } else if (message.type === "release-create" || message.type === "reject-create") {
      if (!releaseCreation) throw new Error("No pending creation");
      releaseCreation(message.type === "reject-create"); releaseCreation = undefined; result = { released: true };
    } else if (message.type === "rotate-invitation") {
      const invitation = await app.issuePairing();
      result = { code: invitation.code };
    } else if (message.type === "restart-listener") {
      const port = app.address.port;
      await app.stop();
      app = await startLanRemoteServer({ dataDir, bridge, port, log: () => undefined });
      result = { port };
    } else if (message.type === "finish-recovery-turn") {
      const run = scenarioRuns.get("recovery");
      if (!run) throw new Error("no admitted fixture turn");
      for (let index = 0; index < 60; index++) scenarioEvent(run, { type: "message_update", message: run.assistant, deltaText: "，流式内容", stream: "delta" });
      const final = { ...run.assistant, content: "即时回复" + "，流式内容".repeat(60), status: "complete" };
      scenarioEvent(run, { type: "message_end", message: final });
      scenarioEvent(run, { type: "agent_end", messageIds: [final.id] });
      result = { completed: true };
    } else throw new Error("unknown recovery fixture command");
    process.send?.({ requestId: message.requestId, result });
  } catch (error) { process.send?.({ requestId: message.requestId, error: error.message }); }
});

async function stop() {
  await app.stop();
  await rm(dataDir, { recursive: true, force: true });
}

process.once("SIGINT", () => void stop().finally(() => process.exit(0)));
process.once("SIGTERM", () => void stop().finally(() => process.exit(0)));
await new Promise(() => undefined);
