// Offline Host/RPC document-history acceptance shared by the compaction fixture.
import assert from "node:assert/strict";

export async function exerciseProfileDocumentVersions({ host, reconcile, sessionId, checkpoint }) {
  const request = (action, extra = {}) => host.call("memory.manage", { action, profileSessionId: sessionId, ...extra });
  const first = (await request("profileDocument")).document;
  assert.ok(first, "Successful Runtime extraction creates a document through reconciliation");
  assert.deepEqual([first.major, first.minor, first.source], [1, 0, "compaction"]);
  assert.deepEqual(first.sections.map(item => item.section),
    ["work_learning", "personal", "stable_preferences", "current_focus", "recent_activity"]);
  assert.ok(first.sections.every(item => typeof item.content === "string" && item.content.length > 0));
  assert.equal((await request("profileHistory")).versions.length, 1);
  const records = await host.call("memory.manage", { action: "list" });

  const save = (expectedVersionId, sections) => request("profileSave", { expectedVersionId, sections });
  const firstEdit = first.sections.map(item => item.section === "personal"
    ? { ...item, content: "User-authored personal background correction." } : item);
  const edited = (await save(first.id, firstEdit)).document;
  assert.deepEqual([edited.major, edited.minor, edited.source], [1, 1, "manual"]);
  const secondEdit = edited.sections.map(item => item.section === "recent_activity"
    ? { ...item, content: "User-authored recent activity, not promoted to evidence." } : item);
  const editedAgain = (await save(edited.id, secondEdit)).document;
  assert.deepEqual([editedAgain.major, editedAgain.minor], [1, 2]);
  await assert.rejects(() => save(edited.id, edited.sections), "Stale document save conflicts");
  await assert.rejects(() => save(editedAgain.id, secondEdit.slice(0, 4)), "Partial chapter save is rejected");
  assert.deepEqual((await request("profileDocument")).document, editedAgain);
  const afterEdits = await host.call("memory.manage", { action: "list" });
  assert.deepEqual(afterEdits.memories, records.memories, "Manual document saves do not rewrite evidence records");
  assert.deepEqual(afterEdits.candidates, records.candidates, "Manual document saves do not confirm candidates");

  const profileDiagnostics = { status: "completed", chunks: 1, failedChunks: 0 };
  await reconcile({ sessionId, checkpointId: checkpoint.id, throughMessageId: checkpoint.throughMessageId,
    candidates: checkpoint.details.assistantMemoryCandidates, profileDiagnostics });
  assert.equal((await request("profileHistory")).versions.length, 3, "Checkpoint replay after edits creates no version");
  assert.deepEqual((await request("profileDocument")).document, editedAgain);
  // A second successful extraction may legitimately admit no new facts.
  await reconcile({ sessionId, checkpointId: `${checkpoint.id}-next`, throughMessageId: checkpoint.throughMessageId,
    candidates: [], profileDiagnostics });
  assert.deepEqual((await request("profileDocument")).document, editedAgain,
    "Reconciliation alone cannot allocate a major before the checkpoint is durable");
  const nextCheckpoint = { ...checkpoint, id: `${checkpoint.id}-next`, details: { ...checkpoint.details,
    assistantMemoryCandidates: [], assistantMemoryReconciliation: { status: "unchanged",
      counts: { saved: 0, candidates: 0, duplicates: 0, rejected: 0 } } } };
  await assert.rejects(() => host.call("session.appendCompaction", { sessionId,
    compaction: { ...nextCheckpoint, summary: "" } }), "Invalid checkpoint must not allocate a version");
  assert.equal((await request("profileHistory")).versions.length, 3);
  await host.call("session.appendCompaction", { sessionId, compaction: nextCheckpoint });
  const next = (await request("profileDocument")).document;
  assert.deepEqual([next.major, next.minor, next.source], [2, 0, "compaction"]);
  assert.deepEqual(next.sections, first.sections,
    "Compaction regenerates every chapter from current records rather than pinning manual prose");
  assert.deepEqual((await request("profileDocument", { versionId: editedAgain.id })).document, editedAgain,
    "Regeneration preserves the prior manual document in immutable history");
  const versions = [first, edited, editedAgain, next];
  assert.deepEqual((await request("profileHistory")).versions.map(item => [item.major, item.minor]),
    [[2, 0], [1, 2], [1, 1], [1, 0]]);
  for (const document of versions) {
    assert.deepEqual((await request("profileDocument", { versionId: document.id })).document, document);
  }
  const foreign = await host.call("session.create", { title: "Foreign profile fixture", mode: "agent" });
  await host.call("session.assistant.register", { sessionId: foreign.session.id });
  const foreignRead = await host.call("memory.manage", { action: "profileDocument", profileSessionId: foreign.session.id, versionId: first.id });
  assert.equal(foreignRead.document, null, "Version ids do not grant cross-session access");
  return { versions, nextCheckpoint };
}

export async function verifyProfileVersionsAfterRestart(host, sessionId, documents) {
  for (const document of documents) {
    const restored = await host.call("memory.manage", { action: "profileDocument", profileSessionId: sessionId, versionId: document.id });
    assert.deepEqual(restored.document, document, "Historical document survives a real Host restart byte-for-byte");
  }
  const latest = await host.call("memory.manage", { action: "profileDocument", profileSessionId: sessionId });
  assert.deepEqual(latest.document, documents.at(-1));
}
