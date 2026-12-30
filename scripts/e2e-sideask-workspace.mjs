/** Offline process boundary check: completed-turn SideAsk snapshots and isolation. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

const dataDir = mkdtempSync(join(tmpdir(), "asterdesk-e2e-sideask-"));
const host = new Host(resolveHostBinary(), dataDir);
const message = (role, content) => ({
  id: randomUUID(), role, content, status: "complete", createdAt: new Date().toISOString(),
});
const append = (sessionId, turnId, row) => host.call("session.appendMessage", { sessionId, turnId, message: row });
const begin = async (sessionId) => (await host.call("session.beginTurn", { sessionId })).turnId;
const end = (turnId, status = "completed") => host.call("session.endTurn", { turnId, status, createNotification: false });
const read = async (id) => (await host.call("session.get", { id })).session;
const conflicts = (error) => error?.errorCode === "CONFLICT";

try {
  await host.start(11);
  const parent = (await host.call("session.create", { title: "SideAsk fixture", mode: "agent" })).session;
  const first = await begin(parent.id);
  const question = message("user", "Completed first question");
  const intermediate = message("assistant", "Earlier answer fragment, repeated fragment");
  const answer = message("assistant", "Completed first answer");
  for (const row of [question, intermediate, answer]) await append(parent.id, first, row);
  await end(first);

  const second = await begin(parent.id);
  await append(parent.id, second, message("user", "Current parent question"));
  const partial = message("assistant", "Persisted fragment in the active turn");
  await append(parent.id, second, partial);
  const fork = (anchor) => host.call("session.fork", {
    sessionId: parent.id, throughMessageId: anchor.id, title: "SideAsk fixture child",
    sideAskParent: { sessionId: parent.id, messageId: anchor.id, question: "Explain that", selectedText: "fragment", selectedTextOccurrence: 1, title: parent.title },
  });
  await assert.rejects(fork(partial), conflicts);
  await assert.rejects(host.call("session.fork", { sessionId: parent.id, throughMessageId: intermediate.id }), conflicts);
  const child = (await fork(intermediate)).session;
  const prefix = await read(child.id);
  assert.deepEqual(prefix.messages, []);
  assert.equal(child.mode, "agent");
  assert.deepEqual(child.messages, []);
  assert.equal(prefix.sideAskParent.sessionId, parent.id);
  await host.call("sidebarPreferences.load", { legacy: {
    sessionMeta: {}, projectMeta: {}, projectSort: "recent", sessionView: { sort: "recent", archived: false },
    openProjectPaths: [], recentProjects: [],
  } });
  await host.call("sidebarPreferences.save", {
    patch: { sessionMeta: { [child.id]: { sideAskParent: prefix.sideAskParent } } },
  });
  console.log("PASS E2E-SIDEASK-completed-turn-snapshot: historical turn expanded; active turn and ordinary busy fork rejected");

  const parentBeforeSelection = await read(parent.id);
  await host.call("session.configureModel", { id: child.id, providerId: "side-fixture-provider", modelId: "side-fixture-model", thinkingLevel: "high" });
  const childSelection = await read(child.id);
  const parentAfterSelection = await read(parent.id);
  assert.equal(childSelection.providerId, "side-fixture-provider");
  assert.equal(childSelection.modelId, "side-fixture-model");
  assert.equal(childSelection.thinkingLevel, "high");
  for (const key of ["providerId", "modelId", "thinkingLevel"]) assert.equal(parentAfterSelection[key], parentBeforeSelection[key]);
  console.log("PASS E2E-SIDEASK-independent-model: child preferences persisted without changing running parent");

  const childTurn = await begin(child.id);
  await append(child.id, childTurn, message("user", "Side question while parent runs"));
  await append(child.id, childTurn, message("assistant", "Independent child response"));
  await end(childTurn, "aborted");
  const childAgain = await begin(child.id);
  await append(child.id, childAgain, message("user", "Continue the side question"));
  await append(child.id, childAgain, message("assistant", "Continuous child conversation"));
  await end(childAgain);
  const parentTail = message("assistant", "Parent continued after child stopped");
  await append(parent.id, second, parentTail);
  await end(second);
  const parentFinal = await read(parent.id);
  const childFinal = await read(child.id);
  assert.ok(parentFinal.messages.some((row) => row.content === parentTail.content));
  assert.ok(!parentFinal.messages.some((row) => row.content === "Independent child response"));
  assert.ok(!childFinal.messages.some((row) => row.content === parentTail.content));
  assert.ok(childFinal.messages.some((row) => row.content === "Continuous child conversation"));
  assert.ok(!childFinal.messages.some((row) => [question.content, intermediate.content, answer.content].includes(row.content)));
  console.log("PASS E2E-SIDEASK-parallel-isolation: independent turns, child stop and follow-up do not stop or write into parent");

  await host.restart(11);
  const restored = await read(child.id);
  assert.deepEqual(restored.messages.map((row) => row.content), childFinal.messages.map((row) => row.content));
  assert.equal(restored.sideAskParent.sessionId, parent.id);
  assert.equal(restored.sideAskParent.selectedTextOccurrence, 1);
  const { preferences } = await host.call("sidebarPreferences.load", {});
  assert.deepEqual(preferences.sessionMeta[child.id].sideAskParent, prefix.sideAskParent);
  assert.equal(restored.modelId, "side-fixture-model");
  assert.equal(restored.thinkingLevel, "high");
  console.log("PASS E2E-SIDEASK-restart: durable relation and independent transcript preserved");
} finally {
  await host.stop();
  rmSync(dataDir, { recursive: true, force: true });
}
