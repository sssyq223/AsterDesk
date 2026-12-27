import { exportBranch } from "./export-native-rollback.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";

// Pass the old checkout's installed agent-runtime directory. Never accept a
// session file as input: even opening an unterminated file can repair it.
const baseline = process.argv[2];
assert(baseline, "Expected a Pi 0.85.1 agent-runtime package directory");
const sdk = resolve(baseline, "node_modules/@earendil-works/pi-coding-agent");
assert.equal(JSON.parse(readFileSync(join(sdk, "package.json"), "utf8")).version, "0.85.1");
const { SessionManager: Previous } = await import(pathToFileURL(join(sdk, "dist/index.js")));
const root = mkdtempSync(join(tmpdir(), "asterdesk-downgrade-"));
const fixture = new URL("../test/fixtures/pi-0.85.1/native.jsonl", import.meta.url);
const source = readFileSync(fixture, "utf8").replace('"PROJECT_ROOT"', () => JSON.stringify(root));
const assistant = JSON.parse(source.trimEnd().split("\n").at(-1)).message;

function preflight(path, status) {
  const checker = fileURLToPath(new URL("./check-native-rollback.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [checker, path], { encoding: "utf8" });
  assert.equal(result.status, status, result.stderr);
  assert.doesNotMatch(result.stderr + result.stdout, /Synthetic follow-up/);
}

function compare(file, expected) {
  const before = readFileSync(file);
  const previous = Previous.open(file);
  assert.deepEqual(readFileSync(file), before, "Old SDK rewrote a new file");
  assert.deepEqual(previous.getBranch().map(entry => entry.id), expected.getBranch().map(entry => entry.id));
  const visible = manager => manager.buildSessionContext().messages.filter(m => m.role !== "system");
  assert.deepEqual(visible(previous), visible(expected), "Downgrade would change replay");
  assert.deepEqual(readFileSync(file), before);
}

try {
  for (const mode of ["extended", "created"]) {
    const original = join(root, "prior.jsonl");
    if (mode === "extended") writeFileSync(original, source);
    const current = mode === "extended" ? SessionManager.open(original) : SessionManager.create(root, root);
    current.appendMessage({ role: "system", content: "Synthetic instruction", timestamp: 1 });
    current.appendMessage({ role: "user", content: "Synthetic follow-up", timestamp: 2 });
    current.appendMessage({ ...assistant, timestamp: 3 });
    current.appendUsage("retry", assistant.provider, assistant.model, assistant.usage);
    const file = current.getSessionFile();
    if (mode === "extended") assert(readFileSync(file, "utf8").startsWith(source));
    compare(file, current);
    const user = current.getBranch().filter(e => e.message?.role === "user").at(-1);
    current.appendCompaction("Recent tasks", user.id, 500);
    compare(file, current);
    preflight(file, 0);
    current.appendContextEdit(user.id, null);
    const edited = readFileSync(file);
    preflight(file, 2);
    assert.deepEqual(readFileSync(file), edited);
    // Prove the hazard on a disposable file only.
    const present = manager => manager.buildSessionContext().messages.some(m => m.content === "Synthetic follow-up");
    assert.equal(present(current), false);
    assert.equal(present(Previous.open(file)), true);
    assert.deepEqual(readFileSync(file), edited);
    const copy = join(root, mode + "-copy.jsonl");
    exportBranch(file, copy, Previous);
    preflight(copy, 0);
    compare(copy, current);
    assert(!readFileSync(copy, "utf8").includes("Synthetic follow-up"));
    assert.throws(() => exportBranch(file, copy, Previous), { code: "EEXIST" });
    assert.deepEqual(readFileSync(file), edited);
    current.appendContextEdit(user.id, { content: "Updated task" });
    const updated = join(root, mode + "-replacement.jsonl");
    exportBranch(file, updated, Previous);
    compare(updated, current);
    assert(!readFileSync(updated, "utf8").includes("Synthetic follow-up"));
    assert(Previous.open(updated).buildSessionContext().messages.some(m => m.content === "Updated task"));
    console.log(mode, "ordinary replay preserved, incompatible context edit blocked");
  }
  preflight(root, 2);
  writeFileSync(join(root, "broken.jsonl"), "Synthetic follow-up");
  preflight(root, 1);
} finally {
  rmSync(root, { recursive: true, force: true });
}
