import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { readFile } from "node:fs/promises";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("speech IPC is on the typed whitelist and renderer API", async () => {
  const [protocol, api, registerSrc] = await Promise.all([
    read("../../../packages/shared/src/protocol.ts"),
    read("../src/lib/api.ts"),
    read("../electron/main/ipc/register.ts"),
  ]);
  assert.match(protocol, /speechTranscribe: "asterdesk\/speech\/transcribe"/);
  assert.match(protocol, /speechSynthesize: "asterdesk\/speech\/synthesize"/);
  assert.match(protocol, /speechGetStatus: "asterdesk\/speech\/getStatus"/);
  assert.match(api, /IPC\.invoke\.speechGetStatus/);
  assert.match(api, /IPC\.invoke\.speechTranscribe/);
  assert.match(api, /validateSpeechSettings/);
  assert.match(registerSrc, /registerSpeechIpc/);
});


test("settings reject an illegal speech protocol id", async () => {
  const { validateSpeechSettings } = await import("@asterdesk/shared");
  assert.throws(
    () =>
      validateSpeechSettings({
        transcribe: { providerId: "p", modelId: "m", protocol: "OpenAI Audio" },
      }),
    /protocol is invalid/,
  );
});

function speechHarness({ transcribeProtocol = "openai_audio", synthesizeProtocol } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "pi-speech-svc-"));
  test.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const scratch = join(dataDir, "scratch", "sess");
  const host = {
    call: async (method) => {
      if (method === "settings.get") {
        return {
          speech: {
            transcribe: { providerId: "p", modelId: "whisper-1", protocol: transcribeProtocol },
            ...(synthesizeProtocol
              ? { synthesize: { providerId: "p", modelId: "tts-1", protocol: synthesizeProtocol } }
              : {}),
          },
        };
      }
      if (method === "providers.get") {
        return { provider: { id: "p", baseUrl: "https://api.openai.com/v1", enabled: true } };
      }
      if (method === "secrets.getForRuntime") return { value: null };
      if (method === "providers.getSecret") return { value: "sk" };
      if (method === "session.getScratchPath") return { path: scratch };
      throw new Error(method);
    },
  };
  return { dataDir, scratch, host };
}

test("speech-service keeps transcription inside session scratch", async () => {
  const { createSpeechService } = await import("../electron/main/services/speech-service.ts");
  const { dataDir, host } = speechHarness();
  const outside = join(dataDir, "outside.wav");
  writeFileSync(outside, "RIFF");
  const speech = createSpeechService({
    dataDir,
    getHost: () => host,
    plugins: { listSpeechAdapters: () => [], getSpeechAdapter: () => undefined, runSpeechAdapter: async () => ({}) },
    logger: { app() {} },
  });
  await assert.rejects(
    () => speech.transcribe({ sessionId: "sess", path: outside }),
    (error) => error.errorCode === "INVALID_ARGUMENT",
  );
  await assert.rejects(
    () => speech.transcribe({ path: outside }),
    (error) => error.errorCode === "INVALID_ARGUMENT",
  );
});

test("speech-service rejects a protocol that cannot transcribe", async () => {
  const { createSpeechService } = await import("../electron/main/services/speech-service.ts");
  const { dataDir, scratch, host } = speechHarness({ transcribeProtocol: "openai_chat_audio" });
  const speech = createSpeechService({
    dataDir,
    getHost: () => host,
    plugins: { listSpeechAdapters: () => [], getSpeechAdapter: () => undefined, runSpeechAdapter: async () => ({}) },
    logger: { app() {} },
  });
  await assert.rejects(
    () => speech.transcribe({ sessionId: "sess", path: join(scratch, "a.wav") }),
    (error) => error.errorCode === "SPEECH_PROTOCOL_UNSUPPORTED",
  );
});

test("disabled assistant voice rejects before provider lookup, network or scratch writes", async () => {
  const { createSpeechService } = await import("../electron/main/services/speech-service.ts");
  const { dataDir } = speechHarness({ synthesizeProtocol: "openai_audio" });
  const methods = [];
  const host = { call: async method => {
    methods.push(method);
    assert.equal(method, "secrets.getForRuntime", "Dedicated voice must not fall back to chat bindings or create scratch");
    return { value: JSON.stringify({ endpoint: "https://speech.example", protocol: "fish_audio", modelId: "s3", apiKey: "fixture", enabled: false }) };
  } };
  const speech = createSpeechService({ dataDir, getHost: () => host,
    plugins: { listSpeechAdapters: () => [], getSpeechAdapter: () => undefined, runSpeechAdapter: async () => { throw Error("No adapter should run"); } },
    logger: { app() {} } });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => { assert.fail("Disabled voice must not make network requests"); };
    await assert.rejects(speech.synthesize({ sessionId: "sess", text: "Reply", dedicatedAudio: true }),
      error => error.errorCode === "SPEECH_NOT_CONFIGURED");
    assert.deepEqual(methods, ["secrets.getForRuntime"]);
  } finally { globalThis.fetch = original; }
});
