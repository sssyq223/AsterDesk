// Real isolated Host, controller scheduler and one-shot extraction. Only provider transport is mocked.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { register } from "node:module";
import { HostProcess } from "../../packages/host-runtime/dist/host-process.js";
import { extractDailyProfile } from "../../packages/agent-runtime/dist/daily-profile.js";
import { genericModelConfig } from "../../packages/agent-runtime/dist/model-capabilities.js";
register(new URL("../../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { DailyProfile } = await import("../../apps/desktop/electron/main/services/daily-profile.ts");
assert.ok(process.env.PI_SCRATCH_DIR);
const dataDir = await mkdtemp(path.join(process.env.PI_SCRATCH_DIR, "daily-profile-"));
const binaryPath = process.env.ASTERDESK_TEST_HOST_BINARY ?? path.resolve("target/debug/asterdesk-host-core.exe");
const open = () => new HostProcess({ dataDir, binaryPath, onStderr: () => {} });
const baseUrl = "https://fixture.invalid/v1";
const provider = { id: "fixture", name: "Fixture", modelId: "model", apiKey: "fixture-only", apiStyle: "openai-chat",
  authKind: "api_key_and_base_url", baseUrl, supportsReasoning: false, supportedThinkingLevels: ["off"],
  modelConfig: { ...genericModelConfig("model", baseUrl), contextWindow: 32000, maxTokens: 4000 } };
const originalFetch = globalThis.fetch;
let host = open();
try {
  await host.handshake();
  const sessionId = (await host.call("session.create", { title: "Assistant", mode: "agent" })).session.id;
  await host.call("session.assistant.register", { sessionId });
  await host.call("memory.settings.set", { enabled: true, assistantEnabled: true, assistantCrossProjectRead: true });
  const worker = (await host.call("session.create", { title: "Worker", projectPath: dataDir, mode: "agent" })).session.id;
  const now = new Date();
  now.setDate(now.getDate() - 1);
  const day = [now.getFullYear(), String(now.getMonth()+1).padStart(2,"0"), String(now.getDate()).padStart(2,"0")].join("-");
  const save = async (scope, content) => (await host.call("memory.save", {
    sessionId: worker, scope, date: day, title: "Progress", content, kind: "fact",
  })).memory;
  await save("project", "Related project goal");
  assert.equal(await host.call("memory.dailyProfile", { sessionId, action: "prepare" }), null);
  const note = await save("daily", "The test milestone passed.");
  let requests = 0;
  globalThis.fetch = async (_, options) => {
    requests++;
    const body = String(options.body);
    assert.ok(body.includes(note.id) && body.includes(day) && body.includes("Related project goal"));
    assert.equal(JSON.parse(body).tools, undefined);
    const content = JSON.stringify({ chapters: { work_learning: [], personal: [], stable_preferences: [], current_focus: [],
      recent_activity: [{ scope: "session", kind: "fact", title: "Milestone", content: "Tests passed.", evidence: note.content,
        evidenceSource: { memoryId: note.id, revision: note.revision } }] }, openItems: [] });
    return new Response(`data: ${JSON.stringify({ id: "daily", choices: [{ index: 0,
      delta: { role: "assistant", content }, finish_reason: null }] })}\n\ndata: {"id":"daily","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } });
  };
  const run = () => new DailyProfile((id, job, signal) => extractDailyProfile(provider, id, job.day, job.context, signal),
    assert.fail, () => {}).tick(sessionId, host, Date.now(), () => true);
  await run();
  assert.equal(requests, 1);
  await host.dispose();
  host = open();
  await host.handshake();
  await run();
  assert.equal(requests, 1);
  const result = await host.call("tools.execute", { sessionId, toolName: "memory_list", toolCallId: "profile",
    mode: "agent", args: { view: "profile" } });
  assert.equal(result.ok, true);
  assert.equal(result.content.day, day);
  assert.equal(result.content.sections.length, 2);
  assert.match(result.content.sections.find(s => s.section === "recent_activity").content, /Tests passed/);
  console.log("Daily profile refresh and on-demand recall passed");
} finally {
  globalThis.fetch = originalFetch;
  await host.dispose();
}
