import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const dir = mkdtempSync(join(tmpdir(), "asterdesk-team-executions-"));
const project = join(dir, "project");
mkdirSync(project);
let host = new Host(resolveHostBinary(), dir);
const pluginId = "pi.session-orchestrator";
const claim = async (m) =>
  (await host.call("session.beginTurn", { sessionId: m.targetSessionId, sessionMessageId: m.id })).turnId;
async function end(turnId) {
  await host.call("session.endTurn", { turnId, status: "completed", createNotification: false });
  await host.call("session.collaboration.settle", { turnId });
}
try {
  await host.start();
  const { team } = await host.call("team.create", { title: "Three-way two-round flow", projectPath: project });
  await host.call("session.configure", { id: team.id, mode: "agent", permissionMode: "auto" });
  const invitation = (await host.call("session.beginTurn", { sessionId: team.id })).turnId;
  const members = [team.members[0]];
  for (const name of ["Producer", "Analyst", "Reviewer"]) {
    const created = await host.call("team.member.create", {
      pluginId,
      sourceSessionId: team.id,
      sourceTurnId: invitation,
      name,
      role: name,
      instructions: "Wait for the exact execution",
      idempotencyKey: name,
    });
    members.push(created.member);
    await end(await claim(created.dispatch));
  }
  await end(invitation);
  const callbacks = (await host.call("session.collaboration.pending", {})).messages;
  if (callbacks.length) await end(await claim(callbacks[0]));
  let leaderTurn = (await host.call("session.beginTurn", { sessionId: team.id })).turnId;
  const definitions = [
    ["P", 0, []],
    ["A", 1, ["P"]],
    ["B", 2, ["P"]],
    ["C", 3, ["P"]],
    ["J", 0, ["A", "B", "C"]],
    ["D", 1, ["J"]],
    ["E", 2, ["J"]],
    ["F", 3, ["J"]],
    ["Z", 0, ["D", "E", "F"]],
  ];
  const input = {
    pluginId,
    sourceSessionId: team.id,
    sourceTurnId: leaderTurn,
    expectedVersion: 0,
    idempotencyKey: "tracked",
    trackExecution: true,
    plan: {
      goal: "Fork, join, fork, join",
      acceptance: "Nine task records and twelve exact handoffs",
      leaderId: members[0].id,
      tasks: definitions.map(([id, owner, dependsOn]) => ({
        id,
        assigneeId: members[owner].id,
        dependsOn,
        brief: "Write and inspect own execution artifact",
      })),
    },
  };
  const published = await host.call("team.plan.publish", input);
  assert.equal(published.dispatches.length, 0);
  assert.equal(
    (await host.call("team.plan.publish", input)).revision.executionRunId,
    published.revision.executionRunId,
  );
  await assert.rejects(host.call("team.plan.publish", { ...input, trackExecution: "yes" }));
  const read = await host.call("team.plan.read", { sourceSessionId: team.id });
  const run = read.executionRun;
  assert.ok(run, "readTeamPlan returns only the selected execution run");
  const execution = (id) => run.executions.find((e) => e.taskId === id);
  const context = (id, turn) => ({
    pluginId,
    sourceSessionId: execution(id).sessionId ?? members[definitions.find((d) => d[0] === id)[1]].sessionId,
    sourceTurnId: turn,
    executionId: execution(id).id,
  });
  async function begin(id, turn) {
    await host.call("team.execution.begin", context(id, turn));
  }
  async function finish(id, turn) {
    const ctx = context(id, turn),
      file = execution(id).artifactDirectory + "/value.txt";
    const written = await host.call("tools.execute", {
      sessionId: ctx.sourceSessionId,
      turnId: turn,
      toolCallId: randomUUID(),
      mode: "agent",
      toolName: "Write",
      args: { path: file, content: id },
    });
    assert.equal(written.ok, true);
    await host.call("session.appendMessage", {
      sessionId: ctx.sourceSessionId,
      turnId: turn,
      message: {
        id: randomUUID(),
        role: "tool",
        toolName: "Write",
        toolCallId: randomUUID(),
        content: "Written " + file,
        createdAt: new Date().toISOString(),
      },
    });
    await host.call("team.execution.finish", { ...ctx, artifacts: [file,...(id==="Z"?["D","E","F"].map(id=>execution(id).artifactDirectory+"/value.txt"):[])] });
  }
  async function handoff(from, to, turn) {
    return host.call("team.execution.handoff", {
      ...context(from, turn),
      sourceExecutionId: execution(from).id,
      targetExecutionId: execution(to).id,
      text: "Read exact upstream artifact",
    });
  }
  await begin("P", leaderTurn);
  await finish("P", leaderTurn);
  for (const [source, workers, join] of [
    ["P", ["A", "B", "C"], "J"],
    ["J", ["D", "E", "F"], "Z"],
  ]) {
    const workerTurns = [];
    for (const id of workers) {
      const result = await handoff(source, id, leaderTurn);
      assert.equal(result.ready, true);
      workerTurns.push([id, await claim(result.dispatch)]);
    }
    await end(leaderTurn);
    const { team: active } = await host.call("team.get", { teamId: team.id });
    assert.equal(active.executionRuns[0].executions.filter((e) => e.status === "running").length, 3);
    for (const [index, [id, turn]] of workerTurns.entries()) {
      await begin(id, turn);
      await finish(id, turn);
      await handoff(id, join, turn);
      await end(turn);
      const pending = (await host.call("session.collaboration.pending", { sessionId: team.id })).messages;
      assert.equal(pending.length, index === 2 ? 1 : 0, "join wakes only after all explicit upstream handoffs");
    }
    const pending = (await host.call("session.collaboration.pending", { sessionId: team.id })).messages;
    const contextMessage = (await host.call("session.collaboration.message", { messageId: pending[0].id })).message;
    assert.equal(contextMessage.teamContext.taskExecution.executionId, execution(join).id);
    assert.equal(contextMessage.teamContext.addressedSummary, undefined);
    assert.ok(contextMessage.content.includes("All 3 upstream tasks"));
    for (const id of workers) assert.ok(contextMessage.content.includes(execution(id).artifactDirectory+"/value.txt"));
    leaderTurn = await claim(pending[0]);
    await begin(join, leaderTurn);
    await finish(join, leaderTurn);
  }
  await host.call("team.summary.publish", {
    teamId: team.id,
    sourceSessionId: team.id,
    sourceTurnId: leaderTurn,
    pluginId,
    text: "Two three-way phases completed.",
    idempotencyKey: "summary",
  });
  await end(leaderTurn);
  let final = (await host.call("team.get", { teamId: team.id })).team;
  assert.equal(final.executionRuns[0].executions.length, 9);
  assert.ok(final.executionRuns[0].executions.every((e) => e.status === "completed" && e.steps === 1));
  assert.equal(final.executionRuns[0].handoffs.length, 12);
  assert.equal(new Set(final.executionRuns[0].handoffs.map(h=>h.messageId)).size,8);
  assert.equal(final.executionRuns[0].handoffs.filter((h) => h.status === "coalesced").length, 0);
  assert.equal((await host.call("session.collaboration.pending", {})).messages.length, 0);
  const saved = JSON.stringify(final.executionRuns);
  await host.stop();
  host = new Host(resolveHostBinary(), dir);
  await host.start();
  final = (await host.call("team.get", { teamId: team.id })).team;
  assert.equal(JSON.stringify(final.executionRuns), saved);
  assert.equal(final.planHistory.length, 1);
  console.log(
    "PASS: three-way parallel fork/join/fork, exact metrics, 12 handoffs, one wake per join, restart history, no final reverse wake",
  );
} finally {
  await host.stop();
  rmSync(dir, { recursive: true, force: true });
}
