#!/usr/bin/env node
/** Print matched inputs or audit a captured pair offline. See team-pair.md. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as pilot from "./e2e/team-pair-fixture.mjs";
import * as reconciliation from "./e2e/team-reconciliation-fixture.mjs";

function metrics(name, arm, timeoutMs) {
  const { elapsedMs, usage, successfulTools, assistantTokens, finalAnswer, approvals } = arm;
  assert(Number.isSafeInteger(elapsedMs) && elapsedMs > 0 && elapsedMs <= timeoutMs, "invalid duration or timeout");
  assert(Number.isSafeInteger(approvals) && approvals >= 0, "invalid approval count");
  const creator = name === "task" ? "Task" : "createTeamMember";
  assert.equal(successfulTools.filter(tool => tool === creator).length, 2, "expected two successful delegations");
  if (name === "team") assert.equal(successfulTools.filter(tool => tool === "publishSummary").length, 1);
  assert.equal(assistantTokens.helpers.length, 2);
  const turns = [assistantTokens.leader, ...assistantTokens.helpers];
  for (const tokens of turns) {
    assert(tokens.length > 0 && tokens.every(value => Number.isSafeInteger(value) && value > 0), "missing assistant usage");
  }
  const total = turns.flat().reduce((sum, value) => sum + value, 0);
  assert.equal(usage.totalTokens, total, "Host delta differs from the leader and two helpers");
  assert.equal(usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens, total);
  const characters = Array.from(finalAnswer.replace(/[\s*]/gu, "")).length;
  assert(characters > 0, "empty answer");
  return { name, elapsedMs, approvals, tokens: total, cached: usage.cacheReadTokens, characters, withinLimit: characters <= 220 };
}

const args = process.argv.slice(2);
const followUp = args[0] === "--reconciliation";
if (followUp) args.shift();
const [command, value] = args;
const { assignments, evidence, rubric } = followUp ? reconciliation : pilot;
const file = followUp ? "team-reconciliation-sample.json" : "team-pair-sample.json";
if (command === "--prompt") {
  assert(Object.hasOwn(assignments, value), "choose task or team");
  console.log(evidence + "\n" + assignments[value]);
} else if (command === "--audit" || !command) {
  const sample = JSON.parse(readFileSync(value ?? new URL("./e2e/" + file, import.meta.url), "utf8"));
  assert.equal(sample.timeoutMs, 180000);
  assert.equal(sample.scenario, followUp ? "reconciliation" : undefined);
  if (followUp) {
    for (const [arm, action] of [[sample.task, "Task.resume"], [sample.team, "sendTeamMessage"]]) {
      assert.equal(arm.successfulTools.filter(tool => tool === action).length, 1, "expected one cross-check");
      assert.equal(arm.approvalDurationsMs.length, arm.approvals);
      assert(arm.approvalDurationsMs.every(ms => Number.isSafeInteger(ms) && ms >= 0 && ms <= arm.elapsedMs));
    }
  }
  assert.deepEqual([...sample.order].sort(), ["task", "team"]);
  const rows = sample.order.map(name => metrics(name, sample[name], sample.timeoutMs));
  console.table(rows);
  console.log("Team/task token ratio", (sample.team.usage.totalTokens / sample.task.usage.totalTokens).toFixed(2));
  console.log("Review the final answers manually against each item");
  for (const item of rubric) console.log("-", item);
} else {
  throw Error("Use [--reconciliation] --prompt task|team or [--reconciliation] --audit [pair.json]");
}
