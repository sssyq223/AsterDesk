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
import { exerciseProfileDocumentVersions, verifyProfileVersionsAfterRestart } from "./profile-document-versions.mjs";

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
const summary = "User background and current goals.";
const results = [];

for (const mode of ["manual", "background", "sources"]) {
  const sourceCount = mode === "sources" ? 1 : 0;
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
    const submittedCandidates = [...candidates];
    const sourceQuote = "The project worker recorded a completed implementation milestone.";
    let sourceRecord;
    if (sourceCount) {
      await host.call("memory.settings.set", { enabled:true, assistantEnabled:true, assistantCrossProjectRead:true });
      const worker = await host.call("session.create", {title:"Offline project worker", mode:"agent", projectPath:dataDir});
      const saved = await host.call("memory.save", {sessionId:worker.session.id, scope:"daily", title:"Project milestone", content:sourceQuote, kind:"fact"});
      sourceRecord = saved.memory;
      assert.ok(sourceRecord);
      const snapshot = await host.call("memory.assistantProfileContext", {sessionId});
      assert.ok(snapshot.sources.some(record => record.id === sourceRecord.id), "Host snapshot includes eligible project source");
      submittedCandidates.push({scope:"session",kind:"fact",profileSection:"recent_activity",title:"Authorized project focus",
        content:"The project reached an implementation milestone.",evidence:sourceQuote,
        evidenceSource:{memoryId:sourceRecord.id,revision:sourceRecord.revision}});
    }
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
    if (sourceRecord) {
      const snapshot = await proxy.call("memory.assistantProfileContext", {sessionId});
      assert.ok(snapshot.sources.some(record => record.id === sourceRecord.id), "Sidecar snapshot includes source");
      const {parseAssistantProfileContext} = await import("../../packages/agent-runtime/dist/assistant-profile-context.js");
      const parsed = parseAssistantProfileContext(snapshot);
      assert.ok(parsed?.sources.some(record => record.id === sourceRecord.id), "Runtime schema retains source");
    }
    let providerRequests = 0;
    const originalInputs = { profile:false, continuation:false };
    globalThis.fetch = async (_url, options) => {
      providerRequests++;
      const body = String(options?.body);

      const profile = body.includes("five-chapter personal assistant profile");
      if (body.includes(evidence[0])) originalInputs[profile ? "profile" : "continuation"] = true;
      const parsed = JSON.parse(body);
      if (profile) {
        assert.ok(body.includes("work_learning") && body.includes("originalConversation"));
        assert.equal(parsed.tools, undefined, "Profile request has no tools");
        if (sourceRecord) {
          assert.ok(body.includes(sourceRecord.id) && body.includes(sourceQuote), "Authorized versioned Host source reaches synthesis");
          assert.ok(!history[0].content.includes(sourceQuote), "Project quote is not an original user statement");
        }
        assert.ok(!body.includes(summary), "Profile source is original conversation, not continuation output");
      } else assert.ok(!body.includes("durable_memory") && !body.includes("work_learning"));
      const output = profile ? JSON.stringify({
        chapters: Object.fromEntries(["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"]
          .map(section => [section, submittedCandidates.filter(candidate => candidate.profileSection === section)])),
        openItems: submittedCandidates.filter(candidate => candidate.kind === "open_item"),
      }) : summary;
      return new Response(`data: ${JSON.stringify({ id: "summary", choices: [{ index: 0,
        delta: { role: "assistant", content: output }, finish_reason: null }] })}\n\ndata: {"id":"summary","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } });
    };
    const baseUrl = "https://fixture.invalid/v1";
    const provider = { id: "fixture", name: "Fixture", modelId: "model", apiKey: "fixture-only", apiStyle: "openai-chat",
      authKind: "api_key_and_base_url", baseUrl, supportsReasoning: false, supportedThinkingLevels: ["off"],
      modelConfig: { ...genericModelConfig("model", baseUrl), contextWindow: 32_000, maxTokens: 4_000 } };
    runtime = new DesktopAgentRuntime({ sessionId, mode: "agent", provider, thinkingLevel: "off", history,
      assistantCoordinator: true, assistantHistoryRecall: true, host: proxy, onEvent: () => {},
      commandShell: { id: "windows-powershell", label: "PowerShell", dialect: "powershell", available: true, isDefault: true } });
    if (mode !== "background") await runtime.compactManually();
    else {
      runtime.contextCompaction.maybeStartBackgroundCompaction();
      assert.ok(runtime.contextCompaction.backgroundCompaction);
      await runtime.contextCompaction.backgroundCompaction.promise;
      assert.equal(await runtime.contextCompaction.installBackgroundCompactionIfReady(true), true);
    }
    assert.ok(providerRequests >= 2 && providerRequests <= 32, "Both independently bounded request paths run");
    assert.deepEqual(originalInputs, {profile:true,continuation:true}, "Both paths receive original user background");
    const checkpoint = runtime.activeCompaction;
    assert.ok(checkpoint);
    assert.equal(checkpoint.summary, "User background and current goals.");
    assert.equal(checkpoint.details.assistantProfileExtraction.status, "completed", JSON.stringify({mode,profile:checkpoint.details.assistantProfileExtraction}));
    assert.deepEqual(checkpoint.details.assistantMemoryReconciliation,
      { status: "saved", counts: { saved: 10 + sourceCount, candidates: 0, duplicates: 0, rejected: 0 } });
    const before = await host.call("memory.manage", { action: "list" });
    assert.equal(before.memories.length, 10 + sourceCount * 2);
    assert.equal(before.candidates.length, 0, "Evidence-checked background facts save without confirmation");
    const profileBefore = await host.call("memory.manage", { action: "list", profileSessionId: sessionId });
    assert.equal(profileBefore.memories.length, 9 + sourceCount, "All supported profile chapters are visible without confirmation");
    assert.deepEqual(profileBefore.memories.filter(item => item.scope === "session").map(item => item.content).sort(), [...discussions, evidence[3], evidence[4], ...(sourceCount ? ["The project reached an implementation milestone."] : [])].sort());
    assert.ok(profileBefore.memories.every(item => item.kind !== "decision"), "Todos remain outside the profile");
    const replay = await proxy.call("memory.compactionReconcile", { sessionId, checkpointId: checkpoint.id,
      throughMessageId: checkpoint.throughMessageId, candidates: checkpoint.details.assistantMemoryCandidates });
    assert.deepEqual([replay.saved, replay.candidates, replay.duplicates, replay.rejected], [0, 0, 10 + sourceCount, 0]);
    const repeated = await host.call("memory.manage", { action: "list" });
    assert.deepEqual(repeated.memories, before.memories, "Duplicate reconciliation must not refresh records");
    assert.deepEqual(repeated.candidates, before.candidates, "Duplicate reconciliation must not refresh candidates");
    const after = await host.call("memory.manage", { action: "list" });
    assert.equal(after.memories.length, 10 + sourceCount * 2);
    assert.deepEqual([...new Set(after.memories.filter(item => item.profileSection).map(item => item.profileSection))].sort(), [...sections].sort());
    const profileAfter = await host.call("memory.manage", { action: "list", profileSessionId: sessionId });
    assert.equal(profileAfter.memories.length, 9 + sourceCount);
    const todo = after.memories.find((item) => item.title === "Fixture 5");
    assert.equal(todo.status, "waiting");
    assert.ok(!todo.profileSection);
    for (const memory of after.memories.filter(memory => memory.id !== sourceRecord?.id)) {
      assert.equal(memory.source, "assistant-compaction", "Automatic writes must not claim user confirmation");
      const detail = await host.call("memory.manage", { action: "get", id: memory.id });
      assert.equal(detail.compactionSource.sessionId, sessionId);
      if (memory.title === "Authorized project focus") {
        assert.equal(detail.compactionSource.messageId, null);
        assert.equal(detail.compactionSource.evidenceSource.memoryId, sourceRecord.id);
        assert.equal(detail.compactionSource.evidenceSource.revision, sourceRecord.revision);
        assert.equal(detail.compactionSource.evidenceSource.quote, sourceQuote);
      } else assert.equal(detail.compactionSource.messageId, "user");
      assert.equal(detail.compactionSource.datePrecision, "unknown");
      assert.ok(!detail.compactionSource.eventDateText);
    }
    const { versions: profileVersions, nextCheckpoint } = await exerciseProfileDocumentVersions({ host, sessionId, checkpoint,
      reconcile: input => proxy.call("memory.compactionReconcile", input) });
    await runtime.dispose(); runtime = undefined;
    await host.dispose(); host = openHost(); await host.handshake();
    const restored = await host.call("memory.manage", { action: "list" });
    assert.equal(restored.memories.length, 10 + sourceCount * 2);
    assert.deepEqual(restored.memories.map((item) => [item.id, item.updatedAt]).sort(),
      after.memories.map((item) => [item.id, item.updatedAt]).sort());
    const restoredProfile = await host.call("memory.manage", { action: "list", profileSessionId: sessionId });
    assert.deepEqual(restoredProfile.memories.map(item => item.id).sort(), profileAfter.memories.map(item => item.id).sort());
    await verifyProfileVersionsAfterRestart(host, sessionId, profileVersions);
    results.push({ mode, saved: 10 + sourceCount, pending: 0, duplicate: 10 + sourceCount, profileWithoutConfirmation: 9 + sourceCount,
      savedSections: 5, restored: 10 + sourceCount * 2, versions: profileVersions.map(item => `v${item.major}.${item.minor}`) });
    const restoredContext = await host.call("session.getContext", { id: sessionId });
    assert.equal(restoredContext.session.compaction.id, nextCheckpoint.id);
    assert.equal(restoredContext.session.compaction.summary, nextCheckpoint.summary);
    assert.deepEqual(restoredContext.session.compaction.details.assistantMemoryReconciliation,
      nextCheckpoint.details.assistantMemoryReconciliation);
  } finally {
    globalThis.fetch = originalFetch;
    await runtime?.dispose();
    await host?.dispose();
  }
}
console.log(JSON.stringify({ ok: true, results }));
