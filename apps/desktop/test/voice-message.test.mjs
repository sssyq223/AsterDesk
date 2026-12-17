import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtemp, mkdir, writeFile, rm, truncate, symlink } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSpeechService } = await import("../electron/main/services/speech-service.ts");
const { createVoiceFileHandler } = await import("../electron/main/services/voice-file.ts");
const { createSendVoiceTool } = await import("../electron/main/services/send-voice.ts");
const { assistantVisibleParts } = await import("../src/features/chat/transcript/assistant-visible-parts.ts");
const { voiceMessageFromTool, MAX_VOICE_AUDIO_BYTES } = await import("@asterdesk/shared");

async function harness(t) {
  const dataDir = await mkdtemp(join(process.env.PI_SCRATCH_DIR, "voice-message-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const scratch = join(dataDir, "scratch", "assistant");
  await mkdir(scratch, { recursive: true });
  const path = join(scratch, "speech-abc123.mp3");
  await writeFile(path, Buffer.from([1, 2, 3, 4]));
  let row;
  const host = { async call(method, params) {
    if (method === "session.getScratchPath") return { path: scratch };
    if (method === "session.getMessage") return { message: params.id === "assistant" && params.messageId === row?.id ? row : null };
    throw Error(method);
  } };
  const reopen = () => createSpeechService({ dataDir, getHost: () => host, plugins: { listSpeechAdapters: () => [] }, logger: { app() {} } });
  return { dataDir, scratch, path, reopen, setRow(value) { row = value; } };
}
const part = message => ({ kind: "activity", items: [{ message }] });

test("assistant sends voice, durable result reloads, projects a voice bubble alongside optional text, and plays without synthesis", async t => {
  const h = await harness(t);
  const send = createSendVoiceTool({ isAssistantSession: async () => true,
    speech: { async synthesize(request) {
      assert.equal(request.dedicatedAudio, true);
      return { path: h.path, mimeType: "audio/mpeg" };
    } } });
  const receipt = await send({ sessionId: "assistant", args: { text: "Spoken reply" } });
  // This is the runtime's object-content -> details event envelope.
  const eventResult = { content: [{ type: "text", text: JSON.stringify(receipt.content) }], details: receipt.content };
  const row = JSON.parse(JSON.stringify({ id: "call-one", role: "tool", toolName: "send_voice", toolStatus: "success",
    toolResult: { ...eventResult, structuredResult: voiceMessageFromTool({ toolName: "send_voice", toolStatus: "success", toolResult: eventResult }) } }));
  h.setRow(row);
  const text = { kind: "message", message: { id: "text", role: "assistant", content: "Optional text" } };
  const projected = assistantVisibleParts([part(row), text]);
  assert.deepEqual(projected.map(p => p.kind), ["voice", "message"]);
  assert.equal(projected[0].voice.text, "Spoken reply");
  assert.equal(assistantVisibleParts([part(row)])[0].kind, "voice", "voice-only replies remain visible");
  const source = await h.reopen().voiceMessageSource({ sessionId: "assistant", messageId: "call-one" });
  assert.equal(source.url, "app-file://voice/assistant/call-one");
  const handler = createVoiceFileHandler(h.reopen());
  const audio = await handler(new Request(source.url));
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get("content-type"), "audio/mpeg");
  assert.deepEqual([...new Uint8Array(await audio.arrayBuffer())], [1, 2, 3, 4]);
  const range = await handler(new Request(source.url, { headers: { Range: "bytes=1-2" } }));
  assert.equal(range.status, 206);
  assert.equal(range.headers.get("content-range"), "bytes 1-2/4");
  assert.deepEqual([...new Uint8Array(await range.arrayBuffer())], [2, 3]);
  assert.equal((await handler(new Request(source.url, { headers: { Range: "bytes=9-" } }))).status, 416);
  const head = await handler(new Request(source.url, { method: "HEAD" }));
  assert.equal(head.headers.get("content-length"), "4");
  assert.equal(await head.text(), "");
  assert.equal((await handler(new Request("app-file://voice/other/call-one"))).status, 404);
  assert.equal((await handler(new Request("app-file://voice/assistant/%2Fetc%2Fpasswd"))).status, 400);
});

test("playback rejects foreign paths, failed or malformed receipts, wrong tool identity and oversized files", async t => {
  const h = await harness(t);
  const valid = { kind: "voice_message", version: 1, path: h.path, mimeType: "audio/mpeg", text: "reply" };
  const row = details => ({ id: "voice", role: "tool", toolName: "send_voice", toolStatus: "success", toolResult: { details } });
  for (const invalid of [{ ...valid, version: 2 }, { ...valid, mimeType: "text/html" }, { ...valid, text: "" }]) {
    h.setRow(row(invalid));
    await assert.rejects(h.reopen().readVoiceMessage({ sessionId: "assistant", messageId: "voice" }));
    assert.deepEqual(assistantVisibleParts([part(row(invalid))]), []);
  }
  for (const patch of [{ toolStatus: "error" }, { isError: true }, { toolName: "other" }]) {
    const message = { ...row(valid), ...patch };
    assert.equal(voiceMessageFromTool(message), null);
    h.setRow(message);
    await assert.rejects(h.reopen().readVoiceMessage({ sessionId: "assistant", messageId: "voice" }));
  }
  const outside = join(h.dataDir, "speech-abc123.mp3");
  await writeFile(outside, "outside");
  h.setRow(row({ ...valid, path: outside }));
  await assert.rejects(h.reopen().readVoiceMessage({ sessionId: "assistant", messageId: "voice" }), /invalid voice message file/);
  const link = join(h.scratch, "speech-def456.mp3");
  try {
    await symlink(outside, link);
    h.setRow(row({ ...valid, path: link }));
    await assert.rejects(h.reopen().readVoiceMessage({ sessionId: "assistant", messageId: "voice" }), /invalid voice message file/);
  } catch (error) { if (error.code !== "EPERM") throw error; t.diagnostic("Symlink creation unavailable without Windows privilege; canonical foreign-path check passed"); }
  await truncate(h.path, MAX_VOICE_AUDIO_BYTES + 1);
  h.setRow(row(valid));
  await assert.rejects(h.reopen().readVoiceMessage({ sessionId: "assistant", messageId: "voice" }), /invalid voice message size/);
});
