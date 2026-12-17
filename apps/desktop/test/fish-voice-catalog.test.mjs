import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { searchFishVoices } = await import("../electron/main/services/fish-voice-catalog.ts");
test("catalog validates input and strips foreign sample URLs", async () => {
  const original = globalThis.fetch;
  const id = "933563129e564b19a115bedd57b7406a";
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url.origin, "https://api.fish.audio");
      assert.equal(options.redirect, "error");
      assert.equal(url.searchParams.get("title"), "Sarah");
      return new Response(JSON.stringify({ items: [{ _id: id, title: "Sarah", samples: [{ audio: "https://evil.example/a.mp3" }] }] }));
    };
    assert.deepEqual(await searchFishVoices({ query: "Sarah", page: 1 }), [{ id, name: "Sarah", sampleUrl: undefined }]);
    await assert.rejects(searchFishVoices({ query: "x", page: 0 }), /Invalid/);
    await assert.rejects(searchFishVoices({ query: "x".repeat(101), page: 1 }), /Invalid/);
  } finally { globalThis.fetch = original; }
});
