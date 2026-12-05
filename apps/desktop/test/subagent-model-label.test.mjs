import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { delegateModelLabel } = await import("../src/features/chat/transcript/model.ts");
const { modelDisplayName } = await import("../src/lib/composer-models.ts");
const t = (key) => key === "chat.thinkingLevels.high" ? "高" : key;
const message = (modelId, providerId, thinkingLevel = "high") => ({
  providerId: "parent", toolArgs: { model: "parent/wrong" },
  toolResult: { details: { modelId, providerId, thinkingLevel } },
});
const providers = [{ id: "a", models: [] }, { id: "b", models: [] }];
const row = (providerId, modelId, displayName) => ({ providerId, modelId, displayName });

test("delegate captions reuse Composer labels for GPT, other models and custom names", () => {
  for (const [id, displayName] of [["gpt-5.6-sol", "GPT-5.6 Sol"],
    ["claude-opus-4-6", "Claude Opus 4.6"], ["deepseek-v4", "DeepSeek V4"],
    ["custom", "myCUSTOM displayName"]]) {
    const catalog = [row("a", id, displayName)];
    const input = message(id, "a");
    const before = structuredClone(input);
    assert.equal(delegateModelLabel(input, providers, { a: catalog }, t), `${displayName} • 高`);
    assert.equal(delegateModelLabel(input, providers, { a: catalog }, t),
      `${modelDisplayName(id, providers[0], catalog)} • 高`);
    assert.deepEqual(input, before);
  }
});

test("provider identity isolates both catalog names and configured aliases", () => {
  const catalogs = { a: [row("a", "same", "First")], b: [row("b", "same", "Second")] };
  assert.equal(delegateModelLabel(message("same", "b"), providers, catalogs, t), "Second • 高");
  const aliased = [{ id: "a", models: [{ id: "same", alias: "Wrong" }] },
    { id: "b", models: [{ id: "same", alias: "my personal NAME" }] }];
  assert.equal(delegateModelLabel(message("same", "b"), aliased, catalogs, t), "my personal NAME • 高");
  for (const id of [undefined, "missing"]) {
    assert.equal(delegateModelLabel(message("same", id), aliased, catalogs, t), "same • 高");
  }
});

test("missing providers and unknown models use Composer fallback without guessing", () => {
  for (const id of ["gpt-5.6-sol", "unknown/private-model"]) {
    assert.equal(delegateModelLabel(message(id), providers, {}, t), `${modelDisplayName(id)} • 高`);
  }
  for (const level of ["off", "omit", undefined, "future"]) {
    const input = message("unknown", "a", level);
    input.toolResult.details.thinkingLevel = level;
    assert.equal(delegateModelLabel(input, providers, {}, t), "unknown");
  }
  assert.equal(delegateModelLabel({ toolResult: {} }, providers, {}, t), "");
});

test("a running Task receipt resolves its label before the child replies", () => {
  // The launch receipt carries the delegate's own providerId, so the label
  // resolves through the provider catalog while the child has said nothing
  // yet. Without it, the row fell back to the wire id until the first
  // reply supplied a providerId (the model name flipped case mid-run).
  const catalog = { a: [row("a", "gpt-6.1-sol", "GPT-6.1 Sol")] };
  const running = message("gpt-6.1-sol", "a");
  const waiting = { items: [] };
  assert.equal(delegateModelLabel(running, providers, catalog, t, waiting), "GPT-6.1 Sol • 高");
  delete running.toolResult.details.providerId;
  assert.equal(delegateModelLabel(running, providers, catalog, t, waiting), "gpt-6.1-sol • 高");
});

test("Task results without provider identity use only exact child model metadata", () => {
  const catalogs = { a: [row("a", "same", "First")], b: [row("b", "same", "Second")] };
  const delegate = { items: [{ kind: "answer", message: { modelId: "same", providerId: "b" } }] };
  assert.equal(delegateModelLabel(message("same"), providers, catalogs, t, delegate), "Second • 高");
  assert.equal(delegateModelLabel(message("same", "a"), providers, catalogs, t, delegate), "First • 高");
  assert.equal(delegateModelLabel(message("different"), providers, catalogs, t, delegate), "different • 高");
  delegate.items[0].kind = "tool";
  assert.equal(delegateModelLabel(message("same"), providers, catalogs, t, delegate), "same • 高");
});
