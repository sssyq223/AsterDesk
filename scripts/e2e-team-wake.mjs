/** Real Host admission, peer handoff, result/receipt coalescing and replay. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const dir = mkdtempSync(join(tmpdir(), "asterdesk-team-wake-"));
const host = new Host(resolveHostBinary(), dir);
const pluginId = "pi.session-orchestrator";
const pending = async sessionId => (await host.call("session.collaboration.pending", { sessionId })).messages;
const claim = async message => (await host.call("session.beginTurn", {
  sessionId: message.targetSessionId, sessionMessageId: message.id,
})).turnId;
async function finish(sessionId, turnId, content) {
  await host.call("session.appendMessage", { sessionId, turnId, message: {
    id: randomUUID(), role: "assistant", content, status: "complete", createdAt: new Date().toISOString(),
  } });
  await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  await host.call("session.collaboration.settle", { turnId });
}
try {
  await host.start(11);
  const { team } = await host.call("team.create", { title: "One result round" });
  const { turnId } = await host.call("session.beginTurn", { sessionId: team.id });
  const members = [];
  for (const name of ["Producer", "Reviewer"]) {
    members.push(await host.call("team.member.create", { pluginId, sourceSessionId: team.id,
      sourceTurnId: turnId, name, role: name, instructions: "Verify evidence", idempotencyKey: name }));
  }
  const producerTurn = await claim(members[0].dispatch);
  await finish(members[1].member.sessionId, await claim(members[1].dispatch), "Ready for evidence");
  const { dispatch: handoff } = await host.call("team.member.send", { pluginId,
    sourceSessionId: members[0].member.sessionId, sourceTurnId: producerTurn,
    targetMemberId: members[1].member.id, text: "Evidence ready", idempotencyKey: "handoff" });
  assert.equal(handoff.notifyOnCompletion, false);
  await finish(members[0].member.sessionId, producerTurn, "Evidence produced");
  await finish(team.id, turnId, "Waiting for review");
  const reviewerTurn = await claim(handoff);
  const { dispatch: report } = await host.call("team.member.send", { pluginId,
    sourceSessionId: members[1].member.sessionId, sourceTurnId: reviewerTurn,
    targetMemberId: team.members[0].id, text: "Evidence verified", idempotencyKey: "report" });
  assert.equal(report.notifyOnCompletion, false);
  assert.equal((await pending(team.id)).length, 0);
  await assert.rejects(claim(report), /waiting for member work/);
  await finish(members[1].member.sessionId, reviewerTurn, "Review complete");
  await host.stop();
  await host.start(11);
  const ready = await pending(team.id);
  assert.equal(ready.length, 1);
  const selected = (await host.call("session.collaboration.message", { messageId: ready[0].id })).message;
  assert.equal(selected.teamContext.depth, 0);
  const summary = await claim(ready[0]);
  await finish(team.id, summary, "Verified");
  await host.call("session.collaboration.settle", { turnId: reviewerTurn });
  assert.equal((await pending(team.id)).length, 0);
  assert.equal((await pending(members[1].member.sessionId))
    .some(m => m.kind === "completion" && m.sourceSessionId === team.id), false);
  assert.equal((await pending(members[0].member.sessionId)).length, 0);
  const timeline = (await host.call("team.get", { teamId: team.id })).team;
  assert.ok(timeline.entries.some(e => e.text === "Evidence verified"));
  console.log("PASS E2E-TEAM-wake — one Leader wake across peer report, receipts, restart and settlement replay; no reverse Leader callback");
} finally {
  await host.stop();
  rmSync(dir, { recursive: true, force: true });
}
