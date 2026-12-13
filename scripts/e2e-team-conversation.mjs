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

async function completeDelivery(dispatch, response) {
  const { message } = await host.call("session.collaboration.message", { messageId: dispatch.id });
  assert.equal(message.teamContext?.instructions, dispatch.teamContext.instructions);
  const turn = await host.call("session.beginTurn", {
    sessionId: message.targetSessionId,
    sessionMessageId: message.id,
  });
  await host.call("session.appendMessage", {
    sessionId: message.targetSessionId,
    turnId: turn.turnId,
    message: uiMessage("user", message.content),
  });
  await host.call("session.appendMessage", {
    sessionId: message.targetSessionId,
    turnId: turn.turnId,
    message: uiMessage("assistant", response),
  });
  await host.call("session.endTurn", { turnId: turn.turnId, status: "completed", createNotification: false });
  await host.call("session.collaboration.settle", { turnId: turn.turnId });
}

async function main() {
  try {
    await host.start(11);
    const created = await host.call("team.create", { title: "Project analysis", projectPath });
    const teamId = created.team.id;
    const leaderId = created.team.members[0].id;
    const userEntry = await host.call("team.message.append", {
      teamId, text: "Compare the project options and report UI trade-offs.", idempotencyKey: "user-entry-1",
    });
    assert.equal(userEntry.entry.speakerKind, "user");

    const leaderTurn = await host.call("session.beginTurn", { sessionId: teamId });
    assert.equal(leaderTurn.teamContext?.memberId, leaderId);
    assert.equal(leaderTurn.teamContext.depth, 0);
    assert.ok(leaderTurn.teamContext.discussion.includes("report UI trade-offs"));
    const researcher = await host.call("team.member.create", {
      pluginId,
      sourceSessionId: teamId,
      sourceTurnId: leaderTurn.turnId,
      name: "Researcher",
      role: "Compare project options",
      instructions: "Focus on project scope and trade-offs.",
      idempotencyKey: "create-researcher-1",
    });
    const reviewer = await host.call("team.member.create", {
      pluginId,
      sourceSessionId: teamId,
      sourceTurnId: leaderTurn.turnId,
      name: "UI reviewer",
      role: "Review user experience",
      instructions: "Assess usability and accessibility.",
      idempotencyKey: "create-reviewer-1",
    });
    assert.equal(researcher.dispatch.teamContext.instructions, "Focus on project scope and trade-offs.");
    assert.ok(researcher.dispatch.teamContext.discussion.includes("Compare the project options"));
    assert.ok(researcher.dispatch.teamContext.members.some((member) => member.id === researcher.member.id));
    const refreshedResearcher = await host.call("session.collaboration.message", { messageId: researcher.dispatch.id });
    assert.ok(refreshedResearcher.message.teamContext.members.some((member) => member.id === reviewer.member.id));
    assert.doesNotMatch(researcher.dispatch.content, /Focus on project scope and trade-offs/);

    const listed = await host.call("session.list");
    assert.ok(listed.sessions.some((session) => session.id === teamId));
    assert.ok(!listed.sessions.some((session) => session.id === researcher.member.sessionId));
    assert.ok(!listed.sessions.some((session) => session.id === reviewer.member.sessionId));
    const legacySession = await host.call("session.create", { title: "Existing Agent", mode: "agent", projectPath });
    const ordinaryTurn = await host.call("session.beginTurn", { sessionId: legacySession.session.id });
    assert.equal(ordinaryTurn.teamContext, undefined);
    await host.call("session.endTurn", { turnId: ordinaryTurn.turnId, status: "completed", createNotification: false });
    await host.call("team.member.add", {
      teamId,
      sessionId: legacySession.session.id,
      name: "Existing Agent",
      role: "Legacy contributor",
      parentId: leaderId,
    });
    const listedAfterLegacyAdd = await host.call("session.list");
    assert.ok(listedAfterLegacyAdd.sessions.some((session) => session.id === legacySession.session.id));

    await completeDelivery(researcher.dispatch, "The options differ mainly in project scope and staffing.");
    await completeDelivery(reviewer.dispatch, "The simpler option has the clearer user journey.");

    const researcherTurn = await host.call("session.beginTurn", { sessionId: researcher.member.sessionId });
    assert.equal(researcherTurn.teamContext, undefined);
    const nested = await host.call("team.member.create", {
      pluginId, sourceSessionId: researcher.member.sessionId, sourceTurnId: researcherTurn.turnId,
      name: "Accessibility", role: "Review interactions", instructions: "Check keyboard support.",
      idempotencyKey: "nested-review",
    });
    assert.equal(nested.member.depth, 2);
    assert.equal(nested.member.parentId, researcher.member.id);
    assert.ok(nested.dispatch.teamContext.members.some((member) => member.id === reviewer.member.id));
    await completeDelivery(nested.dispatch, "Focus order needs review.");
    await assert.rejects(host.call("team.summary.publish", {
      teamId, sourceSessionId: researcher.member.sessionId, sourceTurnId: researcherTurn.turnId,
      text: "Unapproved summary", idempotencyKey: "not-leader",
    }), /Leader/);
    const peerMessage = await host.call("team.member.send", {
      pluginId,
      sourceSessionId: researcher.member.sessionId,
      sourceTurnId: researcherTurn.turnId,
      targetMemberId: reviewer.member.id,
      text: "Can you check whether the smaller scope still covers keyboard accessibility?",
      idempotencyKey: "researcher-to-reviewer-1",
    });
    await host.call("session.appendMessage", {
      sessionId: researcher.member.sessionId,
      turnId: researcherTurn.turnId,
      message: uiMessage("assistant", "I asked the UI reviewer to verify keyboard accessibility."),
    });
    await host.call("session.endTurn", { turnId: researcherTurn.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: researcherTurn.turnId });
    const peerReplay = await host.call("team.member.send", {
      pluginId,
      sourceSessionId: researcher.member.sessionId,
      sourceTurnId: researcherTurn.turnId,
      targetMemberId: reviewer.member.id,
      text: "Can you check whether the smaller scope still covers keyboard accessibility?",
      idempotencyKey: "researcher-to-reviewer-1",
    });
    assert.equal(peerReplay.dispatch.id, peerMessage.dispatch.id);
    assert.equal(peerReplay.entry.id, peerMessage.entry.id);
    await completeDelivery(peerMessage.dispatch, "The smaller scope still needs a keyboard navigation check.");
    await host.call("session.endTurn", { turnId: leaderTurn.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: leaderTurn.turnId });

    const leaderSummaryTurn = await host.call("session.beginTurn", { sessionId: teamId });
    assert.ok(leaderSummaryTurn.teamContext.discussion.includes("Focus order needs review"));
    const summary = await host.call("team.summary.publish", {
      teamId,
      sourceSessionId: teamId,
      sourceTurnId: leaderSummaryTurn.turnId,
      text: "Choose the smaller project scope and add a keyboard accessibility review.",
      idempotencyKey: "leader-summary-1",
    });
    const replay = await host.call("team.summary.publish", {
      teamId,
      sourceSessionId: teamId,
      sourceTurnId: leaderSummaryTurn.turnId,
      text: "Choose the smaller project scope and add a keyboard accessibility review.",
      idempotencyKey: "leader-summary-1",
    });
    assert.equal(summary.entry.id, replay.entry.id);
    await host.call("session.endTurn", { turnId: leaderSummaryTurn.turnId, status: "completed", createNotification: false });
    await host.call("session.collaboration.settle", { turnId: leaderSummaryTurn.turnId });

    const loaded = await host.call("team.get", { teamId });
    assert.deepEqual(loaded.team.entries.map((entry) => entry.kind), [
      "message", "message",
      "message", "message", "message", "message", "message", "message", "message", "summary",
    ]);
    assert.deepEqual(loaded.team.entries.map((entry) => entry.speakerKind), [
      "user", "leader", "leader", "member", "member", "member", "member", "member", "member", "leader",
    ]);
    assert.ok(loaded.team.entries.some((entry) => entry.text.includes("keyboard navigation check")));
    assert.equal(loaded.team.entries.filter((entry) => entry.text.includes("keyboard navigation check")).length, 1);
    assert.equal(loaded.team.entries.at(-1).id, summary.entry.id);
    const sessions = await host.call("session.list");
    assert.equal(sessions.sessions.find((session) => session.id === teamId).kind, "team");

    console.log("PASS E2E-TEAM-conversation-discussion-summary — dynamic member creation, scoped context, peer discussion, sidebar projection, and idempotent summary");
  } finally {
    await host.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
