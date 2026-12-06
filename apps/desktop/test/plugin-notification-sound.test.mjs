import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire, register } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createNotificationSoundService, importNotificationSound } = await import("../electron/main/notification-sound.ts");
const require = createRequire(import.meta.url);
const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
// Bundle real internal modules; replace only Electron's external OS boundary.
const bundle = await build({ entryPoints: [fileURLToPath(new URL("../electron/main/services/desktop-services.ts", import.meta.url))], bundle: true, platform: "node", format: "cjs", write: false, external: ["electron"] });
function fixture(prepareNotificationSound, event = "show") {
  const notifications = [], logs = [];
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; notifications.push(this); }
    show() { if (event) this.emit(event); }
  }
  const module = { exports: {} };
  new Function("require", "module", "exports", bundle.outputFiles[0].text)(name => name === "electron" ? { Notification } : require(name), module, module.exports);
  const services = module.exports.createDesktopServices({ getLogger: () => ({ app: (...args) => logs.push(args) }), getMainWindow: () => null, prepareNotificationSound });
  return { ...services, notifications, logs };
}

test("plugin notifications honor the shared profile's system and None modes", async () => {
  for (const [notificationSound, silent] of [[undefined, false], [{ mode: "system" }, false], [{ mode: "off" }, true]]) {
    const service = createNotificationSoundService({ directory: "unused", getSettings: async () => ({ notificationSound }), player: { play: () => assert.fail("unexpected media"), stop() {} } });
    const f = fixture(service.prepare);
    assert.deepEqual(await f.showPluginNativeNotification({ title: "Plugin", body: "Message" }), { shown: true, permission: "granted" });
    assert.equal(f.notifications[0].options.silent, silent);
    assert.equal(f.getPluginNotificationPermission(), "granted");
    service.dispose();
  }
});

test("authorized plugin delivery plays one custom sound; failures do not play or expose data", async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-plugin-audio-"));
  try {
    const source = join(directory, "sound.mp3");
    await writeFile(source, Buffer.from("ID3fake header for isolated media-edge test"));
    const notificationSound = await importNotificationSound(source, join(directory, "assets"));
    const played = [];
    let playedEdge;
    const playback = new Promise(resolve => { playedEdge = resolve; });
    const service = createNotificationSoundService({ directory: join(directory, "assets"), getSettings: async () => ({ notificationSound }), player: { play: async data => { played.push(data); playedEdge(); }, stop() {} } });
    const f = fixture(service.prepare);
    assert.equal((await f.showPluginNativeNotification({ title: "Plugin", body: "private text" })).shown, true);
    await playback;
    f.notifications[0].emit("show");
    assert.equal(played.length, 1);
    assert.equal(f.notifications[0].options.silent, true);
    const failed = fixture(service.prepare, "failed");
    assert.deepEqual(await failed.showPluginNativeNotification({ title: "Plugin" }), { shown: false, permission: "denied" });
    assert.equal(played.length, 1);
    const broken = fixture(async () => { throw new Error("private path"); });
    assert.equal((await broken.showPluginNativeNotification({ title: "Plugin" })).shown, true);
    assert.equal(broken.notifications[0].options.silent, true);
    assert.ok(!JSON.stringify(broken.logs).includes("private path"));
    service.dispose();
  } finally { await rm(directory, { recursive: true, force: true }); }
});
