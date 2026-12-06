import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { validateNotificationSound, NOTIFICATION_SOUND_MAX_BYTES } = await import("../../../packages/shared/src/notification-sound.ts");
const { createNotificationSoundService, importNotificationSound, readNotificationSound } = await import("../electron/main/notification-sound.ts");
const { registerNotificationSoundIpc } = await import("../electron/main/ipc/notification-sound-ipc.ts");
const { createNativeNotificationDelivery } = await import("../electron/main/native-notification-delivery.ts");
import { IPC } from "@asterdesk/shared";
import { EventEmitter } from "node:events";

const mp3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]);
async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), "asterdesk-sound-"));
  const directory = join(root, "profile 中文", "notification-sounds");
  const source = join(root, "自选铃声.mp3");
  await writeFile(source, mp3);
  try { await run({ root, directory, source }); }
  finally { await rm(root, { recursive: true, force: true }); }
}

test("sound settings accept only explicit modes and content-addressed local asset names", () => {
  assert.deepEqual(validateNotificationSound({ mode: "system" }), { mode: "system" });
  assert.deepEqual(validateNotificationSound({ mode: "off" }), { mode: "off" });
  for (const value of [null, [], "custom", {}, { mode: "bad" }, { mode: "custom", assetId: "../../secret.mp3", name: "x" },
    { mode: "custom", assetId: "a".repeat(64) + ".mp3", name: "secret\npath" }]) {
    assert.throws(() => validateNotificationSound(value));
  }
});

test("native selection imports an immutable copy that survives deletion of the original and restart", () => fixture(async ({ directory, source }) => {
  const sound = await importNotificationSound(source, directory);
  assert.equal(sound.mode, "custom");
  assert.equal(sound.name, "自选铃声.mp3");
  assert.match(sound.assetId, /^[a-f0-9]{64}\.mp3$/);
  assert.deepEqual(await readFile(join(directory, sound.assetId)), mp3);
  assert.deepEqual(await importNotificationSound(source, directory), sound);
  await rm(source);
  const played = [];
  const service = createNotificationSoundService({ directory, getSettings: async () => ({ notificationSound: sound }), player: { play: async data => { played.push(data); }, stop() {} } });
  const prepared = await service.prepare();
  assert.equal(prepared.silent, true);
  await prepared.play();
  assert.deepEqual(played, ["data:audio/mpeg;base64," + mp3.toString("base64")]);
  service.dispose();
}));

test("unsupported, empty, oversized, mismatched and corrupted files fail closed", () => fixture(async ({ root, directory, source }) => {
  for (const [name, bytes] of [["empty.mp3", Buffer.alloc(0)], ["script.mp3", Buffer.from("<script>bad</script>")],
    ["wrong.wav", mp3], ["huge.mp3", Buffer.alloc(NOTIFICATION_SOUND_MAX_BYTES + 1)]]) {
    const path = join(root, name);
    await writeFile(path, bytes);
    await assert.rejects(importNotificationSound(path, directory));
  }
  const sound = await importNotificationSound(source, directory);
  await writeFile(join(directory, sound.assetId), Buffer.from("ID3different content"));
  await assert.rejects(readNotificationSound(sound, directory), /corrupt/);
  await assert.rejects(importNotificationSound(source, directory), /corrupt/);
  await rm(join(directory, sound.assetId));
  await assert.rejects(readNotificationSound(sound, directory));
}));

test("asset links cannot escape the owned sound directory", () => fixture(async ({ root, directory, source }) => {
  const sound = await importNotificationSound(source, directory);
  await rm(join(directory, sound.assetId));
  if (process.platform === "win32") {
    // Directory junctions exercise realpath containment without Developer Mode.
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(directory, sound.assetId), "junction");
  } else await symlink(source, join(directory, sound.assetId));
  await assert.rejects(readNotificationSound(sound, directory), /escaped/);
}));

test("default/system/off modes preserve defaults and do not load or play custom media", async () => {
  for (const [notificationSound, silent] of [[undefined, false], [{ mode: "system" }, false], [{ mode: "off" }, true]]) {
    const service = createNotificationSoundService({ directory: "does-not-exist", getSettings: async () => ({ notificationSound }), player: { play: () => assert.fail("unexpected media"), stop() {} } });
    assert.deepEqual(await service.prepare(), { silent });
    service.dispose();
  }
});

test("an interactive request retired during audio I/O cannot start a late chime", () => fixture(async ({ directory, source }) => {
  const notificationSound = await importNotificationSound(source, directory);
  let eligible = true, plays = 0;
  const service = createNotificationSoundService({ directory, getSettings: async () => ({ notificationSound }), player: { play: async () => { plays++; }, stop() {} } });
  const prepared = await service.prepare();
  const pending = prepared.play(() => eligible);
  eligible = false;
  await pending;
  assert.equal(plays, 0);
  service.dispose();
}));

test("unrelated settings saves do not interrupt audio; a changed sound preference does", async () => {
  let stops = 0;
  const service = createNotificationSoundService({ directory: "unused", getSettings: async () => ({ notificationSound: { mode: "off" } }), player: { play: async () => {}, stop: () => { stops++; } } });
  await service.prepare();
  service.applySettings({ mode: "off" });
  assert.equal(stops, 0);
  service.applySettings({ mode: "system" });
  assert.equal(stops, 1);
  service.dispose();
});

test("settings changes, preview replacement and shutdown cancel stale pending playback", () => fixture(async ({ directory, source }) => {
  const sound = await importNotificationSound(source, directory);
  const played = [];
  let finishSettings;
  const settings = new Promise(resolve => { finishSettings = resolve; });
  const service = createNotificationSoundService({ directory, getSettings: () => settings, player: { play: async data => { played.push(data); }, stop() {} } });
  const stale = service.prepare();
  service.stop();
  finishSettings({ notificationSound: sound });
  assert.deepEqual(await stale, { silent: true });
  const prepared = await service.prepare();
  service.stop();
  await prepared.play();
  assert.equal(played.length, 0);
  await service.preview(sound);
  assert.equal(played.length, 1);
  const pending = service.preview(sound);
  service.dispose();
  await pending;
  assert.equal(played.length, 1);
  await assert.rejects(service.preview(sound), /disposed/);
}));

test("import/preview/stop IPC rejects non-main-window callers and does not accept source paths", async () => {
  const handlers = new Map();
  const selected = { mode: "custom", assetId: "a".repeat(64) + ".mp3", name: "audio.mp3" };
  const calls = [];
  registerNotificationSoundIpc({
    registrar: { handleWithEvent: (channel, handler) => handlers.set(channel, handler), assertMainWindowSender: event => { if (event.sender !== "main") throw new Error("denied"); } },
    choose: async (...args) => { calls.push(args); return selected; },
    preview: async input => { calls.push(input); }, stop: () => { calls.push("stop"); },
  });
  for (const handler of handlers.values()) await assert.rejects(handler({ sender: "plugin" }, selected), /denied/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await handlers.get(IPC.invoke.notificationSoundChoose)({ sender: "main" }, "C:/secret.mp3"), selected);
  assert.deepEqual(calls[0], []);
  await handlers.get(IPC.invoke.notificationSoundPreview)({ sender: "main" }, selected);
  await handlers.get(IPC.invoke.notificationSoundStop)({ sender: "main" });
  assert.deepEqual(calls, [[], selected, "stop"]);
});

test("leaving Settings cannot stop an automatic notification that replaced its preview", () => fixture(async ({ directory, source }) => {
  const notificationSound = await importNotificationSound(source, directory);
  const starts = [];
  const edges = [];
  let release, stops = 0;
  const service = createNotificationSoundService({ directory, getSettings: async () => ({ notificationSound }), player: {
    play: data => {
      release?.();
      starts.push(data);
      const done = new Promise(resolve => { release = resolve; });
      edges.shift()?.();
      return done;
    },
    stop: () => { stops++; release?.(); },
  } });
  const started = () => new Promise(resolve => { edges.push(resolve); });
  const previewStarted = started();
  const preview = service.preview(notificationSound);
  await previewStarted;
  const prepared = await service.prepare();
  const notificationStarted = started();
  const automatic = prepared.play();
  await notificationStarted;
  const before = stops;
  service.stopPreview();
  assert.equal(stops, before);
  assert.equal(starts.length, 2);
  release();
  await Promise.all([preview, automatic]);
  service.dispose();
}));

test("import → saved settings → notification acknowledgement → one custom sound → None", () => fixture(async ({ directory, source }) => {
  let settings = {};
  const played = [];
  let acknowledgePlayback;
  const firstPlayback = new Promise(resolve => { acknowledgePlayback = resolve; });
  const service = createNotificationSoundService({ directory, getSettings: async () => settings, player: { play: async data => { played.push(data); acknowledgePlayback(); }, stop() {} } });
  settings = { notificationSound: await importNotificationSound(source, directory) };
  const handles = [];
  const delivery = createNativeNotificationDelivery({ supported: () => true, allowed: () => true, prepareSound: service.prepare,
    create: options => { const handle = new EventEmitter(); handle.options = options; handle.show = () => handle.emit("show"); handles.push(handle); return handle; }, activate() {}, log() {} });
  const notice = { id: "first", sessionId: "chat", kind: "task", title: "Done", body: "Result" };
  await Promise.all([delivery.show(notice), delivery.show(notice)]);
  await firstPlayback;
  assert.equal(handles.length, 1);
  assert.equal(handles[0].options.silent, true);
  assert.equal(played.length, 1);
  settings = { notificationSound: { mode: "off" } };
  service.stop();
  const before = played.length;
  await delivery.show({ ...notice, id: "next" });
  assert.equal(handles[1].options.silent, true);
  assert.equal(played.length, before);
  service.dispose();
}));
