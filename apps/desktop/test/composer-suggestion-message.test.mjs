import assert from "node:assert/strict";
import test from "node:test";
import { composerSuggestionMessage as parse } from "../src/lib/composer-suggestion-message.ts";

const owner = { pluginId: "fixture", sessionId: "s", turnId: "turn", requestId: "r" };
const probe = { ...owner, kind: "probe", retainForSession: true, replaceRequestId: "old" };
const group = { ...owner, kind: "offer", text: "one", candidates: ["one", "two"], expiresAt: 345,
  probeId: "p", retainForSession: true, controls: { navigate: true, regenerate: false } };

test("only validated suggestion fields cross from the shell event into the composer", () => {
  assert.deepEqual(parse({ ...probe, draft: "untrusted" }), probe);
  assert.deepEqual(parse({ ...group, projectPath: "not forwarded" }), group);
  assert.deepEqual(parse({ kind: "clear", sessionId: "s" }), { kind: "clear", sessionId: "s" });
  assert.deepEqual(parse({ kind: "clear" }), { kind: "clear" });
  const legacy = { ...owner, kind: "offer", text: "one", expiresAt: 123 };
  assert.deepEqual(parse(legacy), legacy);
  const bundled = { ...legacy, pluginId: "pi.tab-prediction", modelKey: "model", expiresAt: null };
  assert.deepEqual(parse(bundled), bundled);
  const ephemeral = { ...legacy, probeId: "p", candidates: ["one"] };
  assert.deepEqual(parse(ephemeral), ephemeral);
});

test("reject malformed retention, controls, scopes and groups instead of falling back", () => {
  for (const value of [null, [], { kind: "clear", sessionId: "" }, { kind: "clear", pluginId: false },
    { ...probe, retainForSession: false }, { ...probe, replaceRequestId: 0 }, { ...probe, controls: {} },
    { ...group, retainForSession: "true" }, { ...group, retainForSession: false }, { ...group, probeId: "" },
    { ...group, expiresAt: null }, { ...group, candidates: ["one", , "three"] }, { ...group, candidates: ["wrong"] },
    { ...group, controls: { command: "do" } }, { ...group, controls: { navigate: 1 } },
    { ...group, controls: [] }, { ...group, controls: null }, { ...group, replaceRequestId: "old" },
  ]) assert.equal(parse(value), null);
});
