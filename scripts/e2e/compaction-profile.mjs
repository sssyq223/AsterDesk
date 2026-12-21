// Offline process-boundary regression. Only provider fetch is a fixture.
// Run after building agent-runtime, host-runtime and host-core. Never uses live data.
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HostProcess } from "../../packages/host-runtime/dist/host-process.js";
import { AgentSidecar } from "../../packages/host-runtime/dist/agent-sidecar.js";
import { DesktopAgentRuntime } from "../../packages/agent-runtime/dist/runtime.js";
import { genericModelConfig } from "../../packages/agent-runtime/dist/model-capabilities.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const scratch = process.env.PI_SCRATCH_DIR;
assert.ok(scratch, "PI_SCRATCH_DIR is required for fixture-owned data");
const binaryPath = process.env.ASTERDESK_TEST_HOST_BINARY ?? path.join(root, "target/debug/asterdesk-host-core.exe");
const originalFetch = globalThis.fetch;
const evidence = ["I studied literature.", "I enjoy gardening.", "Short answers work best for me.",
  "This month I am focusing on my portfolio.", "The portfolio draft is ready.", "I still need to send the draft."];
const sections = ["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"];
const candidates = evidence.map((quote, i) => ({ scope: i < 5 ? "global" : "session",
  kind: i === 2 ? "preference" : i === 5 ? "open_item" : "fact",
  ...(i < 5 ? { profileSection: sections[i] } : {}), title: `Fixture ${i}`, content: quote, evidence: quote }));
const discussions = ["I am working on AsterDesk.", "I am developing Companion Orb.",
  "I am looking for AI roles in Hangzhou.", "I am discussing iOS and App Store review requirements."];
evidence.push(...discussions);
candidates.push(...discussions.map((quote, i) => ({ scope: "session", kind: "fact",
  profileSection: i < 3 ? "current_focus" : "recent_activity", title: `Discussion ${i}`, content: quote, evidence: quote })));
const summary = `User background and current goals.\n<durable_memory>${JSON.stringify(candidates)}</durable_memory>`;
const results = [];

for (const mode of ["manual", "background"]) {
  const dataDir = await mkdtemp(path.join(scratch, `compaction-profile-${mode}-`));
  let host;
  let runtime;
  const openHost = () => new HostProcess({ binaryPath, dataDir, onStderr: () => {} });
  try {
    host = openHost();
    await host.handshake();
    const created = await host.call("session.create", { title: "Offline assistant fixture", mode: "agent" });
    const sessionId = created.session.id;
    await host.call("session.assistant.register", { sessionId });
    const history = [
      { id: "user", role: "user", content: evidence.join(" "), createdAt: "2026-12-20T00:00:00Z" },
      { id: "boundary", role: "assistant", content: "x".repeat(62_000), status: "complete", createdAt: "2026-12-20T00:00:01Z" },
    ];
    for (const message of history) await host.call("session.appendMessage", { sessionId, message });

    // Exercise the production reverse-RPC parser and both authorization policies.
    const sidecar = Object.create(AgentSidecar.prototype);
    const responses = new Map();
    Object.assign(sidecar, { sessionId, host, localTools: new Map(), localToolTimers: new Set(),
      child: { stdin: { writable: true, destroyed: false, write(line) {
        const message = JSON.parse(line); responses.set(message.id, message);
      } } } });
    sidecar.setAssistantSessionResolver(async (id) => (await host.call("memory.settings.get", { sessionId: id })).assistant === true);
    let seq = 0;
    const proxy = { onNotification: (handler) => host.onNotification(handler), async call(method, params) {
      const id = `proxy-${++seq}`;
      await sidecar.onLine(JSON.stringify({ jsonrpc: "2.0", id, method: "host.proxy",
        params: { method, params, sourceSessionId: sessionId } }));
      const reply = responses.get(id); responses.delete(id);
      assert.ok(reply, "Reverse RPC must reply");
      if (reply.error) throw Object.assign(new Error(reply.error.message), reply.error);
      return reply.result;
    } };
    let providerRequests = 0;
    globalThis.fetch = async (_url, options) => {
      providerRequests++;
      const body = String(options?.body);
      assert.ok(body.includes(evidence[0]), "Original user background reaches summary input");
      assert.ok(body.includes("work_learning") && body.includes("without a request to remember"));
      return new Response(`data: ${JSON.stringify({ id: "summary", choices: [{ index: 0,
        delta: { role: "assistant", content: summary }, finish_reason: null }] })}\n\ndata: {"id":"summary","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    };
    const baseUrl = "https://fixture.invalid/v1";
    const provider = { id: "fixture", name: "Fixture", modelId: "model", apiKey: "fixture-only", apiStyle: "openai-chat",
      authKind: "api_key_and_base_url", baseUrl, supportsReasoning: false, supportedThinkingLevels: ["off"],
      modelConfig: { ...genericModelConfig("model", baseUrl), contextWindow: 32_000, maxTokens: 4_000 } };
    runtime = new DesktopAgentRuntime({ sessionId, mode: "agent", provider, thinkingLevel: "off", history,
      assistantCoordinator: true, assistantHistoryRecall: true, host: proxy, onEvent: () => {},
      commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true } });
    if (mode === "manual") await runtime.compactManually();
    else {
      runtime.contextCompaction.maybeStartBackgroundCompaction();
      assert.ok(runtime.contextCompaction.backgroundCompaction);
      await runtime.contextCompaction.backgroundCompaction.promise;
      assert.equal(await runtime.contextCompaction.installBackgroundCompactionIfReady(true), true);
    }
    assert.equal(providerRequests, 1);
    const checkpoint = runtime.activeCompaction;
    assert.ok(checkpoint);
    assert.equal(checkpoint.summary, "User background and current goals.");
    assert.deepEqual(checkpoint.details.assistantMemoryReconciliation,
      { status: "saved", counts: { saved: 6, candidates: 4, duplicates: 0, rejected: 0 } });
    const before = await host.call("memory.manage", { action: "list" });
    assert.equal(before.memories.length, 6);
    assert.equal(before.candidates.length, 4);
    const profileBefore = await host.call("memory.manage", { action: "list", profileSessionId: sessionId });
    assert.equal(profileBefore.memories.length, 5, "Preference and this assistant's four discussions are visible before global confirmation");
    assert.deepEqual(profileBefore.memories.filter(item => item.scope === "session").map(item => item.content).sort(), [...discussions].sort());
    assert.ok(profileBefore.memories.every(item => item.kind !== "decision"), "Todos remain outside the profile");
    const replay = await proxy.call("memory.compactionReconcile", { sessionId, checkpointId: checkpoint.id,
      throughMessageId: checkpoint.throughMessageId, candidates: checkpoint.details.assistantMemoryCandidates });
    assert.deepEqual([replay.saved, replay.candidates, replay.duplicates, replay.rejected], [0, 0, 10, 0]);
    const repeated = await host.call("memory.manage", { action: "list" });
    assert.deepEqual(repeated.memories, before.memories, "Duplicate reconciliation must not refresh records");
    assert.deepEqual(repeated.candidates, before.candidates, "Duplicate reconciliation must not refresh candidates");
    for (const candidate of before.candidates) {
      const accepted = await host.call("memory.manage", { action: "accept", id: candidate.id });
      assert.ok(accepted.memory);
    }
    const after = await host.call("memory.manage", { action: "list" });
    assert.equal(after.memories.length, 10);
    assert.deepEqual([...new Set(after.memories.filter(item => item.profileSection).map(item => item.profileSection))].sort(), [...sections].sort());
    const profileAfter = await host.call("memory.manage", { action: "list", profileSessionId: sessionId });
    assert.equal(profileAfter.memories.length, 9);
    const todo = after.memories.find((item) => item.title === "Fixture 5");
    assert.equal(todo.status, "waiting");
    assert.ok(!todo.profileSection);
    for (const memory of after.memories) {
      const detail = await host.call("memory.manage", { action: "get", id: memory.id });
      assert.equal(detail.compactionSource.sessionId, sessionId);
      assert.equal(detail.compactionSource.messageId, "user");
      assert.equal(detail.compactionSource.datePrecision, "unknown");
      assert.ok(!detail.compactionSource.eventDateText);
    }
    await runtime.dispose(); runtime = undefined;
    await host.dispose(); host = openHost(); await host.handshake();
    const restored = await host.call("memory.manage", { action: "list" });
    assert.equal(restored.memories.length, 10);
    assert.deepEqual(restored.memories.map((item) => [item.id, item.updatedAt]).sort(),
      after.memories.map((item) => [item.id, item.updatedAt]).sort());
    const restoredProfile = await host.call("memory.manage", { action: "list", profileSessionId: sessionId });
    assert.deepEqual(restoredProfile.memories.map(item => item.id).sort(), profileAfter.memories.map(item => item.id).sort());
    results.push({ mode, saved: 6, pending: 4, duplicate: 10, profileBeforeConfirmation: 5, profileAfterConfirmation: 9, confirmedSections: 5, restored: 10 });
    const restoredContext = await host.call("session.getContext", { id: sessionId });
    assert.equal(restoredContext.session.compaction.id, checkpoint.id);
    assert.equal(restoredContext.session.compaction.summary, checkpoint.summary);
    assert.deepEqual(restoredContext.session.compaction.details.assistantMemoryReconciliation,
      checkpoint.details.assistantMemoryReconciliation);
  } finally {
    globalThis.fetch = originalFetch;
    await runtime?.dispose();
    await host?.dispose();
  }
}
console.log(JSON.stringify({ ok: true, results }));
