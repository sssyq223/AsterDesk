#!/usr/bin/env node
/**
 * Offline single-assistant context journey. Build host-core and the JS packages
 * before running this script. Only the model provider is simulated.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { SessionSidecarPool } from "../packages/host-runtime/dist/session-sidecar-pool.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(
  process.env.CARGO_TARGET_DIR ?? join(root, "target"), "debug",
  "asterdesk-host-core" + (process.platform === "win32" ? ".exe" : ""),
));
const scratch = process.env.PI_SCRATCH_DIR || tmpdir();
await mkdir(scratch, { recursive: true });
const directory = await mkdtemp(join(scratch, "assistant-context-"));
const dataDir = join(directory, "data");
const env = {
  HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
  XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory, ASTERDESK_DATA_DIR: dataDir,
  PI_SCRATCH_DIR: directory, NO_PROXY: "127.0.0.1,localhost",
};
let host;
let sidecar;
let requests;
let responses;
let providerError;
const server = createServer(async (req, res) => {
  try {
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    requests.push(request);
    const next = responses.shift();
    assert.ok(next, "unexpected retry or extra model turn");
    const delta = typeof next === "string" ? { content: next } : {
      tool_calls: [{ index: 0, id: randomUUID(), type: "function",
        function: { name: next.name, arguments: JSON.stringify(next.args) } }],
    };
    const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: request.model };
    const frame = (delta, finish_reason) => {
      res.write("data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    frame({ role: "assistant", ...delta }, null);
    frame({}, delta.tool_calls ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) {
    providerError ??= error;
    res.writeHead(400);
    res.end("Invalid fixture request");
  }
});

async function startHost() {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
  await host.handshake();
}

function configuration(sessionId, assistant = true) {
  return {
    sessionId, mode: "agent", thinkingLevel: "off", projectPath: directory,
    assistantCoordinator: assistant, assistantHistoryRecall: assistant,
    provider: {
      id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "", authKind: "none",
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", apiStyle: "openai-chat",
      supportsReasoning: false, supportedThinkingLevels: ["off"],
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
  };
}

// A new pool forces restoration through session.getContext after every change
// to the durable fixture. The production transport binds each child to its ID.
async function exercise(outputs, run) {
  requests = [];
  responses = [...outputs];
  providerError = undefined;
  sidecar = new SessionSidecarPool({
    launch: {
      command: process.execPath, args: [join(root, "packages/agent-runtime/dist/sidecar.js")],
      cwd: directory, env: { ...process.env, ...env },
    },
    onStderr: () => {},
  });
  sidecar.setHost(host);
  sidecar.setAssistantSessionResolver(async sessionId =>
    (await host.call("session.assistant.is", { sessionId })).isAssistant);
  let timeout;
  try {
    await Promise.race([run(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("sidecar did not settle")), 30_000);
    })]);
    if (providerError) throw providerError;
    assert.equal(responses.length, 0, "fixture expected more model calls");
    return requests;
  } finally {
    clearTimeout(timeout);
    await sidecar.dispose();
    sidecar = undefined;
  }
}

async function prompt(sessionId, calls, assistant = true) {
  const reply = "Fixture final answer";
  const steps = calls.map(args => ({ name: "AssistantHistory", args }));
  const wire = await exercise([...steps, reply], async () => {
    let done;
    const ended = new Promise(resolve => { done = resolve; });
    const events = [];
    sidecar.onNotification((method, envelope) => {
      if (method !== "agent.event" || envelope.sessionId !== sessionId) return;
      events.push(envelope.event);
      if (envelope.event.type === "agent_end") done();
    });
    const response = await sidecar.call("agent.prompt", {
      ...configuration(sessionId, assistant), content: "Which option did I choose?", turnId: randomUUID(),
    });
    assert.equal(response.accepted, true);
    await ended;
    const emittedResults = events.filter(e => e.type === "tool_end");
    assert.equal(emittedResults.length, steps.length);
    assert.ok(!JSON.stringify(emittedResults).includes("Cedar-9427"), "quoted source leaked to durable tool results");
    assert.ok(events.some(e => e.type === "message_end" && e.message?.content === reply),
      "final model answer did not reach the bound sidecar");
  });
  const tools = wire[0].tools.map(t => t.function.name);
  assert.equal(tools.includes("AssistantHistory"), assistant, "only the assistant has first-turn history access");
  if (assistant) {
    assert.ok(tools.includes("ToolSearch"));
    assert.ok(!tools.includes("Bash"));
  }
  if (steps.length) {
    assert.ok(wire[1].tools.some(t => t.function.name === "AssistantHistory"));
    assert.ok(!wire[1].tools.some(t => t.function.name === "Bash"));
  }
  assert.ok(!tools.includes("search.sessions"));
  return wire;
}

async function append(sessionId, id, role, content) {
  await host.call("session.appendMessage", {
    sessionId, message: { id, role, content, status: "complete", createdAt: "2026-01-01T08:00:00+08:00" },
  });
}

function result(wire, index) {
  const tool = wire[index].messages.findLast(m => m.role === "tool");
  assert.ok(tool, "expected a tool result in the next provider request");
  return JSON.parse(tool.content);
}

try {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  await startHost();
  const create = async title => (await host.call("session.create", { title, mode: "agent", projectPath: directory })).session.id;
  const assistant = await create("Assistant fixture");
  const worker = await create("Worker fixture");
  await host.call("session.assistant.register", { sessionId: assistant });
  await append(worker, "worker-message", "user", "第二个 worker-private-marker");
  const choices = "Option A is Oak, option B is Cedar-9427.";
  const decision = "选第二个，明天再推进。";
  const confirmation = "Cedar-9427 is planned and has not started.";
  await append(assistant, "question", "user", "What are my options?");
  await append(assistant, "options", "assistant", choices);
  await append(assistant, "decision", "user", decision);
  await append(assistant, "confirmation", "assistant", confirmation);

  const checkpointIds = new Set();
  for (let round = 1; round <= 3; round++) {
    await append(assistant, "question-" + round, "user", "Switch to topic " + round);
    await append(assistant, "answer-" + round, "assistant", "Topic " + round + " is still open.");
    // Exceed the model's retained tail so only a source read can recover
    // the assistant's options behind the user's short selection.
    await append(assistant, "filler-" + round, "user", "Unrelated topic detail ".repeat(2600));
    await append(assistant, "tail-" + round, "assistant", "Latest short response " + round);
    const summary = "## Goal\nDiscuss open topic " + round + ".\n## Progress\nNo work has started.";
    const profile = JSON.stringify({
      work_learning: [], personal: [], stable_preferences: [], current_focus: [], recent_activity: [],
    });
    const [request, extraction] = await exercise([summary, profile], () => sidecar.call("agent.compact", configuration(assistant)));
    assert.match(extraction.messages[0].content, /five-chapter personal assistant profile/);
    assert.ok(JSON.stringify(extraction.messages).includes("originalConversation"));
    const source = JSON.stringify(request.messages);
    assert.ok(source.includes("Switch to topic " + round), "compaction omitted new messages");
    assert.ok(source.includes("Preserve the user's stated reasons"), "assistant-specific retention not applied");
    assert.ok(source.includes("[Recorded at 2026-01-01T00:00:00.000Z]"), "missing UTC source time");
    assert.ok(source.includes("no fresh evidence of progress or authorization"));
    if (round === 1) assert.ok(source.includes("Cedar-9427"));
    if (round > 1) assert.ok(source.includes("Discuss open topic " + (round - 1)));
    const { session } = await host.call("session.getContext", { id: assistant });
    assert.ok(session.compaction.summary.includes(summary));
    assert.equal(session.compaction.throughMessageId, "tail-" + round);
    checkpointIds.add(session.compaction.id);
  }
  assert.equal(checkpointIds.size, 3);
  console.log("PASS three runtime compactions installed distinct Host checkpoints");

  await host.dispose();
  await startHost();
  const wire = await prompt(assistant, [{ query: "第二个", limit: 1 }, { messageId: "worker-message" }]);
  const first = JSON.stringify(wire[0].messages);
  assert.ok(first.includes("Discuss open topic 3."));
  assert.ok(!first.includes("Cedar-9427"));
  assert.ok(!JSON.stringify(wire).includes("worker-private-marker"));
  const { hits, hasMore } = result(wire, 1);
  assert.equal(hasMore, false);
  assert.equal(hits.length, 1);
  const hit = hits[0];
  assert.equal(hit.before.text, choices);
  assert.equal(hit.match.text, decision);
  assert.equal(hit.match.messageId, "decision");
  assert.equal(hit.match.role, "user");
  assert.equal(hit.match.createdAt, Date.parse("2026-01-01T00:00:00Z"));
  assert.match(hit.match.revision, /^[0-9a-f]{64}$/);
  assert.equal(hit.after.text, confirmation);
  assert.deepEqual(result(wire, 2), { hits: [], hasMore: false });
  const expanded = wire[2].messages.filter(m => JSON.stringify(m).includes("Cedar-9427"));
  assert.equal(expanded.length, 1, "keep exactly one original result within the same turn");
  assert.equal(expanded[0].role, "tool");
  assert.deepEqual(JSON.parse(expanded[0].content), { hits, hasMore });
  const restored = await prompt(assistant, []);
  assert.ok(!JSON.stringify(restored).includes("Cedar-9427"), "expanded source survived reuse");
  console.log("PASS cold restore and scoped original exchange, including roles, time and source revision");

  await prompt(worker, [], false);
  await assert.rejects(host.call("assistant.history.search", { sessionId: worker, query: "第二个" }),
    { errorCode: "PERMISSION_DENIED" });
  console.log("PASS worker has no history tool and cannot call the assistant RPC");

  await append(assistant, "withdraw-me", "user", "Withdraw this fixture marker.");
  await append(assistant, "withdraw-reply", "assistant", "Temporary response.");
  const exact = { messageId: "withdraw-me" };
  const before = await prompt(assistant, [exact]);
  assert.equal(result(before, 1).hits[0].match.messageId, exact.messageId);
  await host.call("session.replaceMessages", { sessionId: assistant, messages: [], withdrawLastUserId: exact.messageId });
  const after = await prompt(assistant, [exact]);
  assert.deepEqual(result(after, 1), { hits: [], hasMore: false });
  assert.ok(!JSON.stringify(after).includes("Withdraw this fixture marker."));
  const fresh = await host.call("session.assistant.restart", { requestId: randomUUID(), confirmed: true });
  await assert.rejects(host.call("assistant.history.search", { sessionId: assistant, messageId: "decision" }),
    { errorCode: "PERMISSION_DENIED" });
  const reset = await prompt(fresh.sessionId, [{ messageId: "decision" }]);
  assert.deepEqual(result(reset, 1), { hits: [], hasMore: false });
  console.log("PASS withdrawal revokes the reference and assistant restart retires the source");
} finally {
  await sidecar?.dispose();
  await host?.dispose();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
