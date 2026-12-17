import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createAudioConfigStore } = await import("../electron/main/services/audio-config.ts");
const { parseAudioConfig } = await import("@asterdesk/shared");
const config = { endpoint: "https://speech.example/v1", protocol: "fish_audio", modelId: "s3", voice: "speaker", apiKey: "fixture-secret" };
function harness() {
  let value;
  const calls = [];
  const host = { async call(method, args) {
    calls.push({ method, args });
    if (method === "secrets.getForRuntime") return { value };
    assert.equal(method, "secrets.set");
    value = args.value;
    return { ok: true };
  } };
  return { store: createAudioConfigStore(() => host), host, calls };
}
test("named voices survive reload and default changes without changing the credential", async () => {
  const { store, host } = harness();
  const voices = [{ name: "Sarah", id: "sarah" }, { name: "Alice", id: "alice" }];
  await store.set({ ...config, voice: "sarah", voices });
  const reloaded = createAudioConfigStore(() => host);
  assert.deepEqual((await reloaded.get()).voices, voices);
  await reloaded.set({ ...config, apiKey: "", voice: "alice", voices });
  assert.equal((await reloaded.read()).voice, "alice");
  assert.equal((await reloaded.read()).apiKey, config.apiKey);
  assert.throws(() => parseAudioConfig({ ...config, voices }), /Default voice/);
  assert.throws(() => parseAudioConfig({ ...config, voice: "sarah", voices: [voices[0], voices[0]] }), /Duplicate/);
  assert.equal(parseAudioConfig(config).voice, "speaker");
});
test("Audio config uses host encrypted credentials, reloads, and never returns the key", async () => {
  const { store, host, calls } = harness();
  assert.equal(await store.get(), null);
  const saved = await store.set(config);
  assert.deepEqual(saved, { endpoint: config.endpoint, protocol: "fish_audio", modelId: "s3", voice: "speaker", hasKey: true });
  assert.equal(JSON.stringify(saved).includes(config.apiKey), false);
  const reopened = createAudioConfigStore(() => host);
  assert.deepEqual(await reopened.get(), saved);
  await reopened.set({ ...config, apiKey: "", voice: "new" });
  assert.equal((await reopened.read()).apiKey, config.apiKey);
  await assert.rejects(reopened.set({ ...config, endpoint: "https://other.example", apiKey: "" }), /new API key/);
  assert.equal((await reopened.get()).endpoint, config.endpoint);
  await reopened.set(null);
  assert.equal(await store.get(), null);
  assert.deepEqual(await store.read(), { disabled: true });
  assert.ok(calls.every(({ method }) => method.startsWith("secrets.")));
});
test("serialized edits retain the most recent credential and recover after a rejected edit", async () => {
  const { store } = harness();
  await Promise.all([store.set(config), store.set({ ...config, apiKey: "", modelId: "new-model" })]);
  assert.equal((await store.read()).apiKey, config.apiKey);
  assert.equal((await store.read()).modelId, "new-model");
  await assert.rejects(store.set({ ...config, endpoint: "https://other.example", apiKey: "" }));
  await store.set({ ...config, apiKey: "replacement" });
  assert.equal((await store.read()).apiKey, "replacement");
});
test("boundary rejects invalid protocols, endpoint credentials, non-HTTPS remote URLs and extra fields", () => {
  for (const patch of [{ protocol: "plugin" }, { endpoint: "https://key@audio.example" }, { endpoint: "http://audio.example" },
    { endpoint: "https://audio.example/?key=secret" }, { modelId: " " }, { providerId: "chat-provider" }, { apiKey: 123 }]) {
    assert.throws(() => parseAudioConfig({ ...config, ...patch }));
  }
  assert.equal(parseAudioConfig({ ...config, endpoint: "http://127.0.0.1:8000/v1/" }).endpoint, "http://127.0.0.1:8000/v1");
});

test("voice reply can be disabled and resumed without deleting credentials or voices", async () => {
  const { store, host } = harness();
  const voices = [{ name: "Sarah", id: "speaker" }];
  await store.set({ ...config, voices });
  await store.set({ ...config, voices, apiKey: "", enabled: false });
  const reopened = createAudioConfigStore(() => host);
  assert.equal((await reopened.get()).enabled, false);
  assert.deepEqual((await reopened.get()).voices, voices);
  assert.equal((await reopened.read()).apiKey, config.apiKey);
  await reopened.set({ ...config, voices, apiKey: "", enabled: true });
  assert.equal((await store.get()).enabled, true);
  assert.equal((await store.read()).apiKey, config.apiKey);
  assert.throws(() => parseAudioConfig({ ...config, enabled: "false" }), /enabled/);
});
