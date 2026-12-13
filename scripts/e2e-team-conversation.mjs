import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { Host, resolveHostBinary } from "./e2e/host.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "asterdesk-e2e-team-"));
const host = new Host(resolveHostBinary(), dataDir);
const projectPath = process.cwd();
const pluginId = "pi.session-orchestrator";

function uiMessage(role, content) {
  return { id: randomUUID(), role, content, createdAt: new Date().toISOString(), status: "complete" };
}

async function main() {
  try {
    await host.start(11);
    const created = await host.call("team.create", { title: "Project analysis", projectPath });
    const teamId = created.team.id;
    const memberSession = await host.call("session.create", { title: "Frontend reviewer", mode: "agent", projectPath });
    const memberId = memberSession.session.id;
    const member = await host.call("team.member.add", {
      teamId, sessionId: memberId, name: "Frontend reviewer", role: "UI analysis",
      parentId: created.team.members.find((candidate) => candidate.sessionId === teamId).id,
    });

    const userEntry = await host.call("team.message.append", {
      teamId, text: "Compare the project options and report UI trade-offs.", idempotencyKey: "user-entry-1",
    });
    assert.equal(userEntry.entry.speakerKind, "user");
    const delivery = await host.call("session.collaboration.send", {
      sourceSessionId: teamId, sessionId: memberId, pluginId, kind: "message",
      content: "Compare the project options and report UI trade-offs.",
      idempotencyKey: "member-delivery-1", notifyOnCompletion: false,
    });
    const turn = await host.call("session.beginTurn", { sessionId: memberId, sessionMessageId: delivery.message.id });
    await host.call("session.appendMessage", { sessionId: memberId, turnId: turn.turnId, message: uiMessage("user", delivery.message.content) });
    await host.call("session.appendMessage", { sessionId: memberId, turnId: turn.turnId, message: uiMessage("assistant", "The current UI favors a shared discussion with a separate execution trace.") });
    await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: turn.turnId });

    const leaderReplyTurn = await host.call("session.beginTurn", { sessionId: teamId });
    await host.call("session.appendMessage", { sessionId: teamId, turnId: leaderReplyTurn.turnId, message: uiMessage("user", "What did the team find?") });
    await host.call("session.appendMessage", { sessionId: teamId, turnId: leaderReplyTurn.turnId, message: uiMessage("assistant", "The team recommends shared discussion and visible member traces.") });
    await host.call("session.endTurn", { turnId: leaderReplyTurn.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: leaderReplyTurn.turnId });

    const leaderTurn = await host.call("session.beginTurn", { sessionId: teamId });
    await host.call("session.appendMessage", { sessionId: teamId, turnId: leaderTurn.turnId, message: uiMessage("user", "Summarize the discussion.") });
    await host.call("session.appendMessage", { sessionId: teamId, turnId: leaderTurn.turnId, message: uiMessage("assistant", "Keep discussion shared and inspect member execution in the work panel.") });
    const summary = await host.call("team.summary.publish", {
      teamId, sourceSessionId: teamId, sourceTurnId: leaderTurn.turnId, text: "Keep discussion shared and inspect member execution in the work panel.",
      idempotencyKey: "leader-summary-1",
    });
    const replay = await host.call("team.summary.publish", {
      teamId, sourceSessionId: teamId, sourceTurnId: leaderTurn.turnId, text: "Keep discussion shared and inspect member execution in the work panel.",
      idempotencyKey: "leader-summary-1",
    });
    assert.equal(summary.entry.id, replay.entry.id);
    await host.call("session.endTurn", { turnId: leaderTurn.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: leaderTurn.turnId });

    const loaded = await host.call("team.get", { teamId });
    assert.deepEqual(loaded.team.entries.map((entry) => entry.kind), ["message", "message", "message", "summary"]);
    assert.deepEqual(loaded.team.entries.map((entry) => entry.speakerKind), ["user", "member", "leader", "leader"]);
    assert.equal(loaded.team.entries[1].speakerMemberId, member.member.id);
    assert.equal(loaded.team.entries[2].text, "The team recommends shared discussion and visible member traces.");
    assert.equal(loaded.team.entries[3].text, summary.entry.text);
    const sessions = await host.call("session.list");
    assert.equal(sessions.sessions.find((session) => session.id === teamId).kind, "team");
    assert.equal(loaded.team.members.some((candidate) => candidate.sessionId === memberId), true);

    console.log("PASS E2E-TEAM-conversation-discussion-summary — ordered user/member/leader timeline, existing Agent session, idempotent summary");
  } finally {
    await host.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
