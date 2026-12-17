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

test("ID discovery accepts official signed samples and rejects lookalikes", async () => {
  const original = globalThis.fetch;
  const id = "933563129e564b19a115bedd57b7406a";
  const signed = `https://c97f3361a1c971323738e24f451a0225.r2.cloudflarestorage.com/fish-platform-data/task/${id}.mp3?X-Amz-Signature=fixture`;
  try {
    for (const sample of [signed, `https://platform.r2.fish.audio/task/${id}.mp3`,
      signed.replace("c97f", "evil"), signed.replace("https:", "http:"),
      signed.replace("https://", "https://user@"), signed.replace("/task/", "/other/"),
      signed.replace(".com/", ".com.evil.example/"), `${signed}#fragment`]) {
      globalThis.fetch = async (url, options) => {
        assert.equal(url.href, `https://api.fish.audio/model/${id}`);
        assert.equal(options.headers, undefined);
        return new Response(JSON.stringify({ _id: id, title: "Sarah", samples: [{ audio: sample }] }));
      };
      const [voice] = await searchFishVoices({ query: id, page: 1 });
      assert.equal(voice.sampleUrl, sample === signed || sample.startsWith("https://platform.r2.fish.audio/") ? sample : undefined);
    }
  } finally { globalThis.fetch = original; }
});
