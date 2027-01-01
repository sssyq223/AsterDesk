#!/usr/bin/env node
// Standalone sidecar + real loopback HTTP. All Host operations are synthetic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  "runtime-dir": { type: "string" }, "expect-diagnostics": { type: "boolean", default: false },
  "context-reminder": { type: "boolean", default: false },
} });

const directory = await mkdtemp(join(tmpdir(), "asterdesk-instruction-prefix-"));
const requests = [], executions = [], events = [];
const pending = new Map();
const finished = Promise.withResolvers();
const rules = "REVIEW BEFORE WRITE. Preserve the exact authorized source. ".repeat(values["context-reminder"] ? 20 : 550).trimEnd();
const args = { path: "/synthetic-external/file.ts", content: "authorized source\n" };
let child, reader, stderr = "", deadline;
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/responses");
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const round = requests.length;
    assert.ok(round <= 3, "unexpected model retry");
    if (round === 2) assert.equal(executions.length, 0, "unreviewed Write reached Host");
    const item = round < 3
      ? { type: "function_call", id: `fc_${round}`, call_id: `call_${round}`, name: "Write",
        arguments: JSON.stringify(args), status: "completed" }
      : { type: "message", id: "msg_done", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: "Authorized write completed.", annotations: [] }] };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id: `resp_${round}`, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: `resp_${round}`, status: "completed", output: [item],
        usage: { input_tokens: values["context-reminder"] ? 119_720 : 120, output_tokens: 5,
          total_tokens: values["context-reminder"] ? 119_725 : 125 } } },
    ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    response.end();
  } catch (error) { response.destroy(); finished.reject(error); }
});
function send(message) { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = String(pending.size + 1);
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}
try {
  await cp(values["runtime-dir"] ?? new URL("../packages/agent-runtime/dist-bundle/", import.meta.url), directory, { recursive: true });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  child = spawn(process.execPath, [join(directory, "sidecar.js")], {
    cwd: directory, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-16_000); });
  child.on("error", error => finished.reject(error));
  child.on("exit", code => finished.reject(new Error(`Sidecar exited early: ${code}`)));
  reader = createInterface({ input: child.stdout });
  reader.on("line", line => {
    try {
      const message = JSON.parse(line);
      if (message.method === "host.proxy") {
        const { method, params } = message.params;
        let result = {};
        if (method === "memory.settings.get") result = { active: false };
        if (method === "project.instructions.resolve") result = { entries: [{ source: "AGENTS.md", content: rules }] };
        if (method === "tools.execute") { executions.push(params); result = { ok: true, content: "done" }; }
        send({ id: message.id, result });
      } else if (message.id != null) {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
        else entry.resolve(message.result);
      } else if (message.method === "agent.event") {
        events.push(message.params.event);
        if (message.params.event.type === "error") finished.reject(new Error("Runtime emitted an error"));
        if (message.params.event.type === "agent_end") finished.resolve();
      }
    } catch (error) { finished.reject(error); }
  });
  deadline = setTimeout(() => finished.reject(new Error(`Sidecar timed out\n${stderr}`)), 30_000);
  await Promise.all([rpc("agent.prompt", {
    sessionId: "instruction-prefix-e2e", turnId: "write-turn", content: "Write the authorized external file after reviewing its rules.",
    mode: "agent", thinkingLevel: "off", allowSubagents: false, taskProgressEnabled: false,
    projectPath: "/synthetic-project",
    projectInstructions: { entries: [{ source: "AGENTS.md", content: "INITIAL RULE" }] },
    provider: { id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      apiKey: "", authKind: "none", apiStyle: "responses", supportsReasoning: false, supportedThinkingLevels: ["off"],
      ...(values["context-reminder"] ? { modelConfig: { source: "generic", name: "Fixture", reasoning: false,
        input: ["text"], contextWindow: 156_000, maxTokens: 8_192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } : {}),
    },
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
  }), finished.promise]);
  assert.equal(requests.length, 3);
  assert.equal(executions.length, 1);
  assert.equal(executions[0].toolName, "Write");
  assert.deepEqual(executions[0].args, args);
  assert.equal(executions[0].toolCallId, "call_2|fc_2");
  for (let index = 1; index < requests.length; index++) {
    const previous = requests[index - 1];
    assert.deepEqual(requests[index].input.slice(0, previous.input.length), previous.input);
    assert.deepEqual(requests[index].tools, previous.tools);
    assert.equal(requests[index].prompt_cache_key, previous.prompt_cache_key);
  }
  const added = requests[1].input.slice(requests[0].input.length);
  assert.ok(added.some(item => item.role === "system" && item.content.includes(rules)));
  assert.ok(JSON.stringify(added).includes("asterdesk-instruction-review:"));
  assert.ok(!requests.some(request => request.input.some(item => item.type === "additional_tools")));
  if (values["context-reminder"]) {
    assert.ok(JSON.stringify(requests[1].input).includes("<context_budget>"));
    assert.ok(JSON.stringify(requests[2].input).includes("<context_budget>"));
  }
  assert.ok(events.some(event => event.type === "message_end" && event.message.content === "Authorized write completed."));
  if (values["expect-diagnostics"]) {
    const diagnostics = stderr.split(/\r?\n/).filter(line => line.startsWith("[agent-runtime] request-prefix "))
      .map(line => JSON.parse(line.slice(line.indexOf("{"))));
    const sent = diagnostics.filter(record => record.kind === "request");
    assert.equal(sent.length, 3);
    assert.equal(sent[1].comparison.sharedMessages, requests[0].input.length);
    assert.equal(sent[2].comparison.sharedMessages, requests[1].input.length);
    const fields = diagnostics.filter(record => record.kind === "request-fields");
    assert.equal(fields.length, 2);
    assert.ok(fields.every(record => record.systems.historicalChanged === false));
    assert.deepEqual(fields[1].changed, []);
    assert.ok(diagnostics.every(record => (`[agent-runtime] request-prefix ${JSON.stringify(record)}`).length <= 1024));
    assert.ok(!JSON.stringify(diagnostics).includes(rules));
    assert.ok(!JSON.stringify(diagnostics).includes(args.content));
    console.log("PASS metadata-only request diagnostics in the standalone test bundle");
  }
  console.log("PASS E2E-REQUEST-directory-rule-prefix: standalone Responses sidecar, review/retry, exact input prefixes and Host arguments (offline fixtures)");
} finally {
  clearTimeout(deadline);
  reader?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once("exit", resolve));
    child.kill();
    await exited;
  }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
