#!/usr/bin/env node
// Real runtime + real isolated Host; only the model provider is a loopback fixture.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/index.js";
import { readNdjsonLines } from "../packages/shared/dist/ndjson.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const directory = await mkdtemp(join(tmpdir(), "asterdesk-image-e2e-"));
const project = join(directory, "project");
const image = join(directory, "external.png");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=", "base64");
const host = new Host(resolveHostBinary(), join(directory, "data"));
let scenario;
let runtime;
let notes;
let permissionWork = Promise.resolve();
const requests = [];
const server = createServer(async (request, response) => {
  try {
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push(payload);
    assert.ok(requests.length <= 2, "unexpected provider retry");
    const first = requests.length === 1;
    const delta = first
      ? { tool_calls: [{ index: 0, id: "inspect-image", type: "function", function: { name: "ViewImage", arguments: JSON.stringify({ path: image }) } }] }
      : { content: "Image request completed." };
    const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fixture" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] })}\n\n`);
    response.end("data: [DONE]\n\n");
  } catch (error) { response.destroy(error); }
});

try {
  await mkdir(project);
  await writeFile(image, png);
  await host.start();
  notes = readNdjsonLines(host.child.stdout, line => {
    const note = JSON.parse(line);
    if (note.method !== "permissions.request") return;
    scenario.prompts++;
    assert.equal(note.params.toolName, "ViewImage");
    permissionWork = scenario.action === "abort"
      ? host.call("tools.abort", { sessionId: note.params.sessionId, toolCallId: note.params.toolCallId })
      : host.call("permissions.resolve", { requestId: note.params.requestId, decision: scenario.action });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  for (const [mode, action] of [["auto", "none"], ["ask", "allow-once"], ["accept-edits", "deny"], ["ask", "abort"]]) {
    scenario = { prompts: 0, action };
    requests.length = 0;
    const { session } = await host.call("session.create", { mode: "agent", projectPath: project });
    await host.call("session.configure", { id: session.id, mode: "agent", permissionMode: mode });
    const events = [];
    runtime = new DesktopAgentRuntime({
      host, sessionId: session.id, mode: "agent", projectPath: project, thinkingLevel: "off",
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      provider: {
        id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
        apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"],
        modelConfig: { source: "generic", name: "Fixture", contextWindow: 128000, maxTokens: 2048,
          modalities: { input: ["text", "image"], output: ["text"] }, input: ["text", "image"], reasoning: false },
      },
      onEvent: event => events.push(event.event),
    });
    await runtime.prompt(`Inspect the image at ${image}.`);
    await permissionWork;
    assert.equal(requests.length, 2, JSON.stringify(events.filter(event => event.type === "error")));
    assert.equal(scenario.prompts, mode === "auto" ? 0 : 1);
    const success = mode === "auto" || action === "allow-once";
    assert.equal(JSON.stringify(requests[1].messages).includes(`data:image/png;base64,${png.toString("base64")}`), success);
    const result = events.find(event => event.type === "tool_end" || event.type === "tool_execution_end");
    assert.ok(result, "runtime emits the completed tool result");
    if (!success) assert.match(JSON.stringify(requests[1].messages), action === "abort" ? /aborted|cancelled/ : /permission denied/);
    assert.deepEqual(await readFile(image), png, "source stays in place");
    await runtime.dispose();
    runtime = undefined;
    console.log(`PASS E2E-VIEW-IMAGE-host-authorization ${mode}/${action}: ${success ? "image reaches model" : "text-only rejection"}`);
  }
} finally {
  await runtime?.dispose();
  notes?.close();
  await host.stop();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
