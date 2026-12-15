import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { Host, resolveHostBinary } from "./e2e/host.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "asterdesk-e2e-team-"));
const host = new Host(resolveHostBinary(), dataDir);
const projectPath = join(dataDir, "project");
mkdirSync(projectPath);
writeFileSync(join(projectPath, "review.txt"), "Initial draft");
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

async function approvalRace() {
  const { team } = await host.call("team.create", { title: "Concurrent review", projectPath });
  await host.call("session.configure", { id: team.id, mode: "agent", permissionMode: "ask" });
  const { turnId } = await host.call("session.beginTurn", { sessionId: team.id });
  const toolCallId = randomUUID();
  const approval = host.call("tools.execute", {
    sessionId: team.id, turnId, toolCallId, mode: "agent", toolName: "Write",
    args: { path: "race.txt", content: "Unreviewed" },
  });
  try {
    const deadline = Date.now() + 10_000;
    let request;
    while (!request && Date.now() < deadline) {
      request = host.matchingNotifications("permissions.request", n => n.params.toolCallId === toolCallId)[0];
      if (!request) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(request, "Write should wait for user approval");
    const { dispatch } = await host.call("team.member.create", {
      pluginId, sourceSessionId: team.id, sourceTurnId: turnId, name: "Reviewer",
      role: "Review", instructions: "Check scope.", idempotencyKey: "review-during-approval",
    });
    await host.call("permissions.resolve", { requestId: request.params.requestId, decision: "allow-once" });
    assert.equal((await approval).errorCode, "TEAM_FEEDBACK_PENDING");
    assert.equal(existsSync(join(projectPath, "race.txt")), false);
    await host.call("session.collaboration.fail", { messageId: dispatch.id, error: "Unavailable" });
    await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  } finally {
    await Promise.allSettled([approval]);
  }
}

async function main() {
  try {
    process.env.ASTERDESK_BUILTIN_PLUGINS_DIR = fileURLToPath(new URL("../apps/desktop/resources/plugins/", import.meta.url));
    const firstRun = new Host(resolveHostBinary(), dataDir);
    try {
      await firstRun.start(11);
      const plugin = (await firstRun.call("plugins.list")).plugins.find(p => p.id === pluginId);
      assert.ok(plugin?.bundled && plugin.source === "builtin" && plugin.enabled, "A new profile needs the bundled SessionTask tool");
      assert.deepEqual(plugin.permissions, ["agent.tool.register", "desktop.control", "models.list"]);
      await firstRun.call("plugins.disable", { id: pluginId });
    } finally {
      await firstRun.stop();
    }
    await host.start(11);
    const restored = (await host.call("plugins.list")).plugins.find(p => p.id === pluginId);
    assert.equal(restored.enabled, false, "Restart must respect an explicit disable");
    await host.call("plugins.enable", { id: pluginId });
    const created = await host.call("team.create", { title: "Project analysis", projectPath });
    const teamId = created.team.id;
    const leaderId = created.team.members[0].id;
    await host.call("session.configure", { id: teamId, mode: "agent", permissionMode: "accept-edits" });
    const userEntry = await host.call("team.message.append", {
      teamId, text: "Compare the project options and report UI trade-offs.", idempotencyKey: "user-entry-1",
    });
    assert.equal(userEntry.entry.speakerKind, "user");

    const leaderTurn = await host.call("session.beginTurn", { sessionId: teamId });
    assert.equal(leaderTurn.teamContext?.memberId, leaderId);
    assert.equal(leaderTurn.teamContext.depth, 0);
    assert.ok(leaderTurn.teamContext.discussion.includes("report UI trade-offs"));
    const researchInvite = {
      pluginId,
      sourceSessionId: teamId,
      sourceTurnId: leaderTurn.turnId,
      name: "Researcher",
      role: "Compare project options",
      instructions: "Focus on project scope and trade-offs.",
      idempotencyKey: "create-researcher-1",
    };
    const researcher = await host.call("team.member.create", researchInvite);
    const repeatedInvite = await host.call("team.member.create", researchInvite);
    const leaderTool = (toolName, args) => host.call("tools.execute", {
      sessionId: teamId, turnId: leaderTurn.turnId, toolCallId: randomUUID(), mode: "agent", toolName, args,
    });
    const write = () => leaderTool("Write", { path: "answer.txt", content: "Reviewed" });
    assert.equal((await leaderTool("Read", { path: "review.txt" })).ok, true);
    assert.equal((await write()).errorCode, "TEAM_FEEDBACK_PENDING");
    assert.equal((await leaderTool("Edit", { path: "review.txt", tag: "ABCD", ops: "PUT 1.=1:" })).errorCode,
      "TEAM_FEEDBACK_PENDING");
    assert.equal(existsSync(join(projectPath, "answer.txt")), false);
    assert.equal(repeatedInvite.entry.id, researcher.entry.id);
    assert.equal(repeatedInvite.entry.invitation, true);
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
    assert.equal((await write()).errorCode, "TEAM_FEEDBACK_PENDING");
    await completeDelivery(reviewer.dispatch, "The simpler option has the clearer user journey.");
    assert.equal((await write()).ok, true);
    assert.equal(readFileSync(join(projectPath, "answer.txt"), "utf8"), "Reviewed");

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
    const beforeSummary = await host.call("session.collaboration.pending", { sessionId: teamId });
    assert.equal(beforeSummary.messages.length, 0, "active leader must not queue duplicate contributions");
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
    const callbacks = await host.call("session.collaboration.pending", { sessionId: teamId });
    assert.equal(callbacks.messages.length, 0, "summarized contributions must not wake the leader again");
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
    assert.ok(loaded.team.entries.some(entry => entry.invitation && entry.speakerKind === "leader"));
    assert.equal(loaded.team.entries.at(-1).id, summary.entry.id);
    const request = loaded.team.entries.find(e => e.id === peerMessage.entry.id);
    assert.deepEqual(request.deliveries, [{ memberId: reviewer.member.id, status: "completed" }]);
    assert.ok(loaded.team.entries.some(e => e.replyToEntryId === request.id && e.speakerMemberId === reviewer.member.id));
    const direct = { teamId, text: "@Researcher Check dates", targetMemberIds: [researcher.member.id], idempotencyKey: randomUUID() };
    await assert.rejects(host.call("team.message.append", { ...direct, targetMemberIds: [reviewer.member.id, randomUUID()] }), /member/);
    const receipt = await host.call("team.message.append", direct);
    const retry = await host.call("team.message.append", direct);
    assert.equal(retry.entry.id, receipt.entry.id);
    await assert.rejects(host.call("team.message.append", { ...direct, targetMemberIds: [reviewer.member.id] }), /CONFLICT|different/);
    const pending = await host.call("session.collaboration.pending", { sessionId: researcher.member.sessionId });
    const deliveries = pending.messages.filter(m => m.content === direct.text);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].notifyOnCompletion, false);
    const routed = (await host.call("team.get", { teamId })).team.entries;
    assert.equal(routed.filter(e => e.text === direct.text).length, 1);
    assert.deepEqual(routed.at(-1).deliveries, [{ memberId: researcher.member.id, status: "queued" }]);
    const dispatched = await host.call("session.collaboration.message", { messageId: deliveries[0].id });
    await completeDelivery(dispatched.message, "Dates confirmed");
    const answered = (await host.call("team.get", { teamId })).team.entries;
    assert.equal(answered.at(-1).replyToEntryId, receipt.entry.id);
    assert.equal(answered.at(-2).deliveries[0].status, "completed");
    const page = await host.call("team.get", { teamId, afterSeq: answered.length - 1, limit: 1 });
    assert.equal(page.team.entries[0].replyToEntryId, receipt.entry.id);
    const followUp = "@all Recheck the dates in one sentence";
    await host.call("team.message.append", {
      teamId, text: followUp, targetMemberIds: [leaderId, researcher.member.id], idempotencyKey: randomUUID(),
    });
    const inbox = await host.call("session.collaboration.pending", { sessionId: researcher.member.sessionId });
    const requestId = inbox.messages.find(m => m.content === followUp).id;
    const review = await host.call("session.collaboration.message", { messageId: requestId });
    await completeDelivery(review.message, "Dates confirmed again");
    const leaderInbox = await host.call("session.collaboration.pending", { sessionId: teamId });
    assert.equal(leaderInbox.messages.length, 1);
    const callback = await host.call("session.collaboration.message", { messageId: leaderInbox.messages[0].id });
    const discussion = callback.message.teamContext.discussion;
    assert.equal(discussion.split(followUp).length - 1, 1, "one copy of the addressed question");
    assert.equal(discussion.split("Dates confirmed again").length - 1, 1, "one copy of the short reply");
    await completeDelivery(callback.message, "The dates still match.");
    const multi = await host.call("team.message.append", { ...direct, text: "@all Check facts", targetMemberIds: [leaderId, researcher.member.id, reviewer.member.id], idempotencyKey: randomUUID() });
    const group = (await host.call("team.get", { teamId })).team.entries.at(-1);
    assert.equal(multi.entry.id, group.id);
    assert.equal(group.deliveries.length, 2);
    const pendingGroup = (await host.call("session.collaboration.pending", {})).messages
      .filter(m => m.content === group.text && m.notifyOnCompletion);
    assert.equal(pendingGroup.length, 2);
    await host.call("session.collaboration.cancel", {
      sessionId: pendingGroup[0].targetSessionId, messageId: pendingGroup[0].id,
    });
    await host.call("session.collaboration.fail", { messageId: pendingGroup[1].id, error: "Unavailable" });
    const settled = (await host.call("team.get", { teamId })).team.entries.at(-1);
    assert.deepEqual(settled.deliveries.map(d => d.status).sort(), ["cancelled", "failed"]);
    const sessions = await host.call("session.list");
    assert.equal(sessions.sessions.find((session) => session.id === teamId).kind, "team");

    await approvalRace();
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
