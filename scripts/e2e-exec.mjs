#!/usr/bin/env node
// Offline process/packaging check. Provider and Host are fixture-owned edges.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const directory = await mkdtemp(join(tmpdir(), "asterdesk-exec-e2e-"));
const requests = [];
const events = [];
const paths = [];
const heldCalls = [];
const pending = new Map();
const prefixRecords = [];
const prefixReady = Promise.withResolvers();
let stderr = "";
let child;
let reader;
let diagnosticReader;
let resolveEnd;
const nextEnd = () => new Promise((resolve) => { resolveEnd = resolve; });
const ended = nextEnd();
let entered;
const blocked = new Promise((resolve) => { entered = resolve; });
const stalled = new Set();
let stopping = false;
const script = 'const results = await Promise.all(["desktop", "runtime", "host"].map(path => tools.Grep({pattern:"TODO",path,headLimit:10}))); text(results);';
const server = createServer(async (request, response) => {
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    assert.ok(requests.length <= 4, "unexpected model retry");
    const first = requests.length === 1 || requests.length === 3;
    const delta = first
      ? { tool_calls: [{ index: 0, id: "call_exec_" + requests.length, type: "function", function: { name: "exec", arguments: JSON.stringify({ code: script }) } }] }
      : { content: requests.length === 4 ? "Ready again." : "Three searches completed." };
    const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fixture" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  } catch (error) { response.destroy(error); resolveEnd(Promise.reject(error)); }
});
const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
function rpc(method, params) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out\n${stderr}`)); }, 20_000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}

try {
  // Copy outside the repository to prove the bundle needs no node_modules.
  await cp(new URL("../packages/agent-runtime/dist-bundle/", import.meta.url), directory, { recursive: true });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  child = spawn(process.execPath, [join(directory, "sidecar.js")], { cwd: directory, windowsHide: true,
    env: { ...process.env, ASTERDESK_REQUEST_DIAGNOSTICS: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-10_000); });
  diagnosticReader = createInterface({ input: child.stderr });
  diagnosticReader.on("line", line => {
    if (!line.startsWith("[agent-runtime] request-prefix ")) return;
    try {
      const record = JSON.parse(line.slice(line.indexOf("{")));
      prefixRecords.push(record);
      if (record.kind === "usage" && record.request === 2) prefixReady.resolve();
    } catch (error) { prefixReady.reject(error); }
  });
  child.on("error", (error) => resolveEnd(Promise.reject(error)));
  reader = createInterface({ input: child.stdout });
  reader.on("line", (line) => {
    try {
      const message = JSON.parse(line);
      if (message.method === "host.proxy") {
        const { method, params } = message.params;
        if (stopping && ["tools.execute", "tools.abort", "tools.exec.end"].includes(method)) {
          stalled.add(method);
          if (method === "tools.execute") entered();
          if (method === "tools.abort") assert.equal(params.toolName, "Grep");
          return;
        }
        if (method === "tools.execute") {
          assert.equal(params.toolName, "Grep");
          paths.push(params.args.path);
          heldCalls.push(message.id);
          // All three must be in flight before any receives its answer.
          if (heldCalls.length === 3) {
            for (const id of heldCalls) send({ id, result: { ok: true, content: { count: 0, matches: [], truncated: false } } });
          }
        } else send({ id: message.id, result: method === "tools.exec.begin" ? { scope: "fixture-scope" } : method === "memory.settings.get" ? { active: false } : {} });
      } else if (message.id != null) {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
      } else if (message.method === "agent.event") {
        events.push(message.params.event);
        if (message.params.event.type === "agent_end") resolveEnd();
      }
    } catch (error) { resolveEnd(Promise.reject(error)); }
  });
  const deadline = setTimeout(() => resolveEnd(Promise.reject(new Error(`exec did not settle\n${stderr}`))), 25_000);
  try {
    const prompt = {
      sessionId: "exec-e2e", turnId: "exec-e2e-turn", content: "Run the three independent searches using exec.", mode: "agent", behaviorMode: "fast", thinkingLevel: "off",
      provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    };
    await rpc("agent.prompt", prompt);
    await ended;
    const prefixTimeout = setTimeout(() => prefixReady.reject(new Error("Request diagnostics did not settle")), 5_000);
    try { await prefixReady.promise; } finally { clearTimeout(prefixTimeout); }
    const prefixRequests = prefixRecords.filter(record => record.kind === "request");
    assert.equal(prefixRequests.length, 2);
    assert.equal(prefixRequests[0].comparison, null);
    assert.equal(prefixRequests[1].comparison.toolsChanged, false);
    assert.equal(prefixRequests[1].comparison.sharedMessages, requests[0].messages.length);
    assert.equal(prefixRequests[1].comparison.firstChangedMessage, null);
    assert.ok(!JSON.stringify(prefixRecords).includes(script));
    assert.ok(!JSON.stringify(prefixRecords).includes(prompt.content));
    console.log("PASS E2E-REQUEST-prefix-diagnostics: final HTTP prefix metadata and usage, no fixture prompt or script text");
    assert.deepEqual(paths, ["desktop", "runtime", "host"]);
    assert.equal(requests.length, 2);
    assert.ok(requests[0].tools.some((tool) => tool.function?.name === "exec"));
    assert.ok(requests[0].tools.some((tool) => tool.function?.name === "Edit"));
    assert.ok(requests[0].tools.some((tool) => tool.function?.name === "Write"));
    for (const request of requests) {
      for (const name of ["Read", "ReadContext", "PatchEdit", "Glob", "Grep"]) {
        assert.ok(!request.tools.some((tool) => tool.function?.name === name), `${name} must stay inside exec`);
      }
    }
    const toolMessages = requests[1].messages.filter((message) => message.role === "tool");
    assert.equal(toolMessages.length, 1);
    assert.ok(JSON.stringify(toolMessages[0]).includes("Grep: ok"));
    assert.ok(events.some((event) => event.type === "message_end" && event.message.role === "assistant" && event.message.content === "Three searches completed."));
    console.log("PASS E2E-EXEC-read-orchestration: standalone sidecar + bundled worker/WASM, three overlapping Host calls, one tool result and final answer (offline fixtures)");
    stopping = true;
    const stopped = nextEnd();
    await rpc("agent.prompt", { ...prompt, turnId: "blocked-turn", content: "Search again." });
    await Promise.race([blocked, stopped.then(() => { throw new Error("Search ended before reaching the Host"); })]);
    await Promise.all([rpc("agent.abort", { sessionId: prompt.sessionId, turnId: "blocked-turn" }), stopped]);
    assert.deepEqual(stalled, new Set(["tools.execute", "tools.abort", "tools.exec.end"]));
    stopping = false;
    const recovered = nextEnd();
    await rpc("agent.prompt", { ...prompt, turnId: "recovery-turn", behaviorMode: "safe", content: "Are you ready?" });
    await recovered;
    assert.ok(events.some((event) => event.type === "message_end" && event.message.content === "Ready again."));
    console.log("PASS E2E-EXEC-stop: unanswered execution, abort and scope cleanup allow the next turn");
  } finally { clearTimeout(deadline); }
} finally {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  reader?.close();
  diagnosticReader?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  }
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
