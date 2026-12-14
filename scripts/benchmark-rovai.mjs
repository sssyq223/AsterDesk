// Replay AsterDesk observations with the upstream public reply verifier.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [root, command, key] = process.argv.slice(2);
assert(root, "Pass the reviewed Rovai checkout. See scripts/e2e/team-pair.md");
const cases = resolve(root, "qualification/context-regression/cases");
const read = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n").trim();
const sample = JSON.parse(read(new URL("./e2e/rovai-sample.json", import.meta.url)));
const order = ["117-task", "117-team", "118-team", "118-task"];

function prompt(name) {
  assert(order.includes(name));
  const dir = resolve(cases, "DEMO-" + name.slice(0, 3) + "-prose-v2");
  const mapping = name.endsWith("team")
    ? "SessionTask.createTeamMember for each contributor or partner, wait for their replies and use publishSummary for the final user-facing response."
    : "one Task child for each contributor or partner, wait for their replies and give the final user-facing response yourself.";
  return read(resolve(dir, "fixture/README.md")) + "\n" + read(resolve(dir, "prompt.txt")) +
    "\n\nAsterDesk mapping: use " + mapping + " Use the default model, no nested delegation, no files, network or other tools.";
}

// Combine individual invitations into one logical round. Preserve the link
// to the original dispatch so a later correction cannot replace a first reply.
function project(arm) {
  const recipients = Array.from({ length: arm.helpers }, (_, i) => String(i + 1));
  const messages = [{ id: "round", author: "lead", recipients, inputs: [], body: "" }];
  for (const { helper, initial, body } of arm.replies) {
    assert(recipients.includes(String(helper)) && typeof initial === "boolean");
    const author = String(helper);
    const input = initial ? "round" : "followup-" + messages.length;
    if (!initial) messages.push({ id: input, author: "lead", recipients: [author], inputs: [], body: "" });
    messages.push({ id: String(messages.length), author, recipients: ["lead"], inputs: [input], body });
  }
  messages.push({ id: "final", author: "lead", recipients: [], inputs: [], userMention: true, body: arm.final });
  return { lead: "lead", messages };
}

if (command === "--prompt") {
  console.log(prompt(key));
} else {
  assert.equal(command, "--audit");
  const { evaluatePublicReply } = await import(pathToFileURL(resolve(root, "scripts/lib/qualification-public-replies-v2.mjs")).href);
  for (const name of order) {
    const arm = sample[name];
    const campfire = name.startsWith("117");
    const kind = campfire ? "campfire" : "grill";
    assert.equal(arm.helpers, campfire ? 2 : 1);
    assert.equal(arm.tokens, arm.assistantTokens.reduce((sum, n) => sum + n, 0));
    const record = project(arm);
    const passed = evaluatePublicReply(record, kind);
    console.log(name, "CHK-REPLY", passed ? "PASS" : "FAIL", arm.tokens, "tokens", arm.elapsedMs, "ms");
    // This is replay of a frozen observation, including the known failure.
    assert.equal(passed, name !== "117-team");
    assert.equal(evaluatePublicReply({ ...record, messages: [] }, kind), false);
  }
}
