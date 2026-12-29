#!/usr/bin/env node
// Offline process regression: real sidecar and delegates, fixture-owned HTTP/Host edges.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { readNdjsonLines } from "../packages/shared/dist/ndjson.js";

const scenarios = new Map();
const events = [];
const waiters = new Set();
const pending = new Map();
let sequence = 0;
let stderr = "";
const server = createServer(async (request, response) => {
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    const parent = payload.model.startsWith("parent-");
    const scenario = scenarios.get(payload.model.replace(/^(parent|child)-/, ""));
    assert.ok(scenario, "only fixture models are admitted");
    let delta;
    let toolUse = false;
    if (parent) {
      const step = scenario.step++;
      assert.ok(step <= 10, "unexpected parent retry");
      toolUse = step < 8;
      delta = toolUse ? { tool_calls: [{ index: 0, id: "call-" + (++sequence), type: "function", function: {
        name: step % 2 ? "TaskWait" : "Task",
        arguments: JSON.stringify(step % 2 ? { mode: "all" } : { agent: "explorer", task: "Inspect fixture", ...(step ? { resume: scenario.first } : {}) }),
      } }] } : { content: "Stopped retrying." };
    } else {
      scenario.children++;
      assert.ok(scenario.children <= 4, "unexpected child launch");
      delta = { content: "" }; // Real SubagentRun settles with SUBAGENT_NO_REPORT.
    }
    const base = { id: "fixture-" + (++sequence), object: "chat.completion.chunk", created: 1, model: payload.model };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write("data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] }) + "\n\n");
    response.write("data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: toolUse ? "tool_calls" : "stop" }] }) + "\n\n");
    response.end("data: [DONE]\n\n");
  } catch (error) { response.destroy(error); }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + server.address().port + "/v1";
const model = modelId => ({ id: "fixture", name: "Fixture", baseUrl, modelId, apiKey: "", authKind: "none",
  apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] });
const child = spawn(process.execPath, [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))], { stdio: ["pipe", "pipe", "pipe"] });
const exited = once(child, "exit");
child.stderr.on("data", chunk => { stderr += chunk; });
const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
readNdjsonLines(child.stdout, line => {
  const message = JSON.parse(line);
  if (message.method === "host.proxy") {
    send({ id: message.id, result: message.params.method === "session.get" ? { session: { messages: [] } } : {} });
  } else if (message.id != null) {
    const item = pending.get(message.id);
    if (!item) return;
    pending.delete(message.id); clearTimeout(item.timer);
    if (message.error) item.reject(new Error(JSON.stringify(message.error)));
    else item.resolve(message.result);
  } else if (message.method === "agent.event") {
    const envelope = message.params;
    events.push(envelope);
    const scenario = scenarios.get(envelope.sessionId);
    const event = envelope.event;
    if (scenario && event.type === "message_end" && event.message.toolName === "Task") {
      const id = event.message.toolResult?.details?.delegationId;
      if (id && !scenario.first) scenario.first = id;
    }
    for (const waiter of waiters) {
      if (!waiter.predicate(envelope)) continue;
      waiters.delete(waiter); clearTimeout(waiter.timer); waiter.resolve(envelope);
    }
  }
});
function rpc(method, params) {
  const id = "rpc-" + (++sequence);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + " timed out\n" + stderr)); }, 20_000);
    pending.set(id, { resolve, reject, timer }); send({ id, method, params });
  });
}
function eventAfter(offset, predicate) {
  const existing = events.slice(offset).find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const waiter = { predicate, resolve, timer: undefined };
    waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error("Event timed out\n" + stderr + "\n" + JSON.stringify({ scenarios: [...scenarios], events: events.map(e => ({ sessionId: e.sessionId, parentToolCallId: e.parentToolCallId, type: e.event.type, tool: e.event.message?.toolName, result: e.event.message?.toolResult, error: e.event.error })) }))); }, 20_000);
    waiters.add(waiter);
  });
}
async function run(action) {
  const scenario = { step: 0, children: 0, first: undefined };
  scenarios.set(action, scenario);
  const config = { sessionId: action, mode: "agent", provider: model("parent-" + action), thinkingLevel: "off",
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: [{ name: "explorer", description: "Inspect fixture", tools: ["Read"], prompt: "Inspect fixture", source: "builtin",
      model: { providerId: "fixture", modelId: "child-" + action } }],
    subagentProviders: { ["fixture/child-" + action]: model("child-" + action) },
  };
  async function attempt(turnId, approve) {
    const offset = events.length;
    await rpc("agent.prompt", { ...config, turnId, resumeSubagentReports: true, content: "Inspect and retry the same delegation." });
    const envelope = await eventAfter(offset, e => e.sessionId === action && e.event.type === "asktool_request");
    const request = envelope.event.request;
    assert.equal(scenario.children, 3, "fourth launch waits for approval");
    assert.ok(request.questions[0].question.includes("SUBAGENT_NO_REPORT"));
    assert.equal(events.slice(offset).filter(e => e.sessionId === action && e.event.type === "asktool_request").length, 1);
    const answeredOffset = events.length;
    if (action === "cancel") await rpc("agent.abort", { sessionId: action, turnId });
    else await rpc("asktool.resolve", { sessionId: action, requestId: request.requestId, answers: approve ? [["Retry just this once"]] : [null] });
    await eventAfter(offset, e => e.sessionId === action && e.turnId === turnId && !e.parentToolCallId && e.event.type === "agent_end");
    if (approve) await eventAfter(answeredOffset, e => e.sessionId === action && e.event.type === "message_end" && e.event.message.toolName === "Task" &&
      e.event.message.toolResult?.details?.status === "failed");
    assert.equal(scenario.children, approve ? 4 : 3);
    await assert.rejects(rpc("asktool.resolve", { sessionId: action, requestId: request.requestId, answers: [["Retry just this once"]] }), /ASKTOOL_NOT_FOUND/);
  }
  await attempt(action + "-1", action === "approve");
  if (action === "skip") {
    scenario.step = 6;
    await attempt(action + "-2", true);
  }
  await rpc("agent.disposeSession", { sessionId: action });
}
try {
  for (const action of ["approve", "skip", "cancel"]) await run(action);
  console.log("PASS delegation retry process E2E: 3 live failures, approve once, skip, cancel, late answer, new user turn");
} finally {
  for (const item of pending.values()) clearTimeout(item.timer);
  for (const waiter of waiters) clearTimeout(waiter.timer);
  child.stdin.end(); child.kill(); await exited;
  await new Promise(resolve => server.close(resolve));
}
