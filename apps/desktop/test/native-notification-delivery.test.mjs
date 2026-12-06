import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createNativeNotificationDelivery } from "../electron/main/native-notification-delivery.ts";
import { shouldShowNativeNotification } from "../electron/main/notification-policy.ts";
import { observeNativeNotificationResolution } from "../electron/main/native-notification-resolution.ts";
import { IPC } from "@asterdesk/shared";

const notice = { id: "n1", sessionId: "s1", kind: "task", title: "Done", body: "Open the result" };
function fixture(options = {}) {
  const handles = [], logs = [], activations = [];
  const view = { viewingSessionId: "s1", windowVisible: true, windowFocused: options.focused !== false };
  const delivery = createNativeNotificationDelivery({
    supported: () => options.supported !== false,
    icon: () => options.icon,
    allowed: input => shouldShowNativeNotification({ ...input, ...view }),
    create: input => {
      if (options.constructThrows) throw new Error("failed");
      const handle = new EventEmitter();
      handle.options = input;
      handle.close = () => { handle.closed = true; handle.emit("close"); };
      handle.show = () => {
        if (options.showThrows) throw new Error("failed");
        if (options.event !== null) handle.emit(options.event ?? "show");
      };
      handles.push(handle);
      return handle;
    },
    activate: input => { activations.push(input); },
    log: (event, data) => logs.push({ event, data }),
    timeoutMs: 10,
    prepareSound: options.prepareSound,
  });
  return { ...delivery, handles, logs, activations, view };
}

test("a focused current task uses header-only branding and retains the system sound", async () => {
  const f = fixture({ icon: "C:\\AsterDesk\\resources\\app-icon.ico" });
  assert.deepEqual(await f.show(notice), { shown: true });
  assert.equal(Object.hasOwn(f.handles[0].options, "icon"), false);
  assert.equal(f.handles[0].options.silent, false);
  assert.equal(f.handles[0].options.id, notice.id);
  assert.deepEqual(f.logs.map(x => x.event), ["notification.requested", "notification.shown"]);
});

test("missing icon resources still allow delivery with system header branding", async () => {
  const f = fixture();
  assert.deepEqual(await f.show(notice), { shown: true });
  assert.equal(Object.hasOwn(f.handles[0].options, "icon"), false);
});

test("concurrent sources and read/event replays cannot produce duplicate banners or sounds", async () => {
  const f = fixture({ event: null });
  const pending = f.show(notice);
  assert.equal(f.show(notice), pending);
  f.handles[0].emit("show");
  await pending;
  assert.deepEqual(await f.show(notice), { shown: true });
  assert.equal(f.handles.length, 1);
  await f.show({ ...notice, id: "next-turn" });
  assert.equal(f.handles.length, 2);
});

test("native errors, thrown calls and missing acknowledgement settle with explicit reasons", async () => {
  for (const [options, reason] of [
    [{ event: "failed" }, "delivery-failed"], [{ event: null }, "delivery-timeout"],
    [{ showThrows: true }, "show-threw"], [{ constructThrows: true }, "show-threw"],
    [{ event: "close" }, "closed-before-show"],
  ]) {
    const f = fixture(options);
    assert.deepEqual(await f.show(notice), { shown: false, reason });
    assert.equal(f.logs.filter(x => x.event === "notification.unconfirmed").length, 1);
    assert.ok(!JSON.stringify(f.logs).includes(notice.body));
  }
});

test("late Action Center activation keeps the original session and only invokes once", async () => {
  const f = fixture({ event: null });
  await f.show(notice);
  f.handles[0].emit("click");
  f.handles[0].emit("click");
  await Promise.resolve();
  assert.deepEqual(f.activations, [notice]);
});

test("visible interactive prompts stay quiet; background asks remain eligible", async () => {
  const f = fixture();
  assert.equal((await f.show({ ...notice, kind: "interactive" })).reason, "visible-interactive-request");
  assert.equal(f.handles.length, 0);
  assert.equal((await f.show({ ...notice, kind: "interactive", sessionId: "other" })).shown, true);
});

test("unsupported and invalid inputs do not construct a notification", async () => {
  const f = fixture({ supported: false });
  assert.equal((await f.show(notice)).reason, "unsupported");
  assert.equal((await f.show({ ...notice, title: " " })).reason, "invalid-input");
  assert.equal(f.handles.length, 0);
});

test("resolving a permission closes exactly its native request and fences a late replay", async () => {
  const f = fixture({ focused: false });
  await f.show({ ...notice, kind: "interactive", id: "permission" });
  await f.show({ ...notice, kind: "interactive", id: "other-request" });
  f.dismissInteractive("permission");
  assert.equal(f.handles[0].closed, true);
  assert.equal(f.handles[1].closed, undefined);
  assert.equal((await f.show({ ...notice, kind: "interactive", id: "permission" })).shown, false);
  f.dismissInteractive("resolved-before-show");
  assert.equal((await f.show({ ...notice, kind: "interactive", id: "resolved-before-show" })).shown, false);
  assert.equal(f.handles.length, 2);
});

test("restoring the displayed session closes its interactive prompt while preserving other sessions", async () => {
  const f = fixture({ focused: false });
  await f.show({ ...notice, kind: "interactive", id: "current" });
  await f.show({ ...notice, kind: "interactive", id: "other", sessionId: "s2" });
  await f.show({ ...notice, id: "completed" });
  f.view.windowFocused = true;
  f.dismissViewedInteractive();
  assert.equal(f.handles[0].closed, true);
  assert.equal(f.handles[1].closed, undefined);
  assert.equal(f.handles[2].closed, undefined);
});

test("successful permission, question and plan replies dismiss their request; failures preserve it", async () => {
  for (const [channel, field] of [[IPC.invoke.toolResolvePermission, "requestId"], [IPC.invoke.askToolResolve, "requestId"], [IPC.invoke.plansResolve, "proposalId"]]) {
    const f = fixture({ focused: false });
    await f.show({ ...notice, kind: "interactive", id: "approval" });
    observeNativeNotificationResolution(channel, [{ [field]: "approval" }], { ok: false }, f.dismissInteractive);
    assert.equal(f.handles[0].closed, undefined);
    observeNativeNotificationResolution(channel, [{ [field]: "approval" }], { ok: true }, f.dismissInteractive);
    assert.equal(f.handles[0].closed, true);
  }
});

test("a prompt acknowledged after focus changes closes immediately instead of lingering", async () => {
  const f = fixture({ focused: false, event: null });
  const pending = f.show({ ...notice, kind: "interactive" });
  f.view.windowFocused = true;
  f.handles[0].emit("show");
  await pending;
  assert.equal(f.handles[0].closed, true);
});

test("custom audio silences the system sound and only plays once after native acknowledgement", async () => {
  let sounds = 0;
  const f = fixture({ event: null, prepareSound: async () => ({ silent: true, play: async () => { sounds++; } }) });
  const pending = f.show(notice);
  assert.equal(f.show(notice), pending);
  await Promise.resolve();
  assert.equal(f.handles[0].options.silent, true);
  assert.equal(sounds, 0);
  f.handles[0].emit("show");
  await pending;
  await Promise.resolve();
  assert.equal(sounds, 1);
  await f.show(notice);
  assert.equal(sounds, 1);
});

test("off mode, failed deliveries and sound errors never add a system sound or fail delivery", async () => {
  const quiet = fixture({ prepareSound: async () => ({ silent: true }) });
  assert.deepEqual(await quiet.show(notice), { shown: true });
  assert.equal(quiet.handles[0].options.silent, true);
  let sounds = 0;
  const failed = fixture({ event: "failed", prepareSound: async () => ({ silent: true, play: async () => { sounds++; } }) });
  assert.equal((await failed.show(notice)).shown, false);
  assert.equal(sounds, 0);
  const broken = fixture({ prepareSound: async () => { throw new Error("private path"); } });
  assert.equal((await broken.show(notice)).shown, true);
  assert.equal(broken.handles[0].options.silent, true);
  assert.ok(broken.logs.some(x => x.event === "notification.sound-failed"));
  assert.ok(!JSON.stringify(broken.logs).includes("private path"));
});

test("a late native acknowledgement after timeout cannot replay custom audio", async () => {
  let sounds = 0;
  const f = fixture({ event: null, prepareSound: async () => ({ silent: true, play: async () => { sounds++; } }) });
  assert.equal((await f.show(notice)).reason, "delivery-timeout");
  f.handles[0].emit("show");
  await Promise.resolve();
  assert.equal(sounds, 0);
});


test("resolving an interactive request while sound settings load prevents a stale banner or chime", async () => {
  let ready, sounds = 0;
  const settings = new Promise(resolve => { ready = resolve; });
  const f = fixture({ focused: false, prepareSound: () => settings });
  const pending = f.show({ ...notice, kind: "interactive" });
  f.dismissInteractive(notice.id);
  ready({ silent: true, play: async () => { sounds++; } });
  assert.deepEqual(await pending, { shown: false, reason: "resolved-interactive-request" });
  assert.equal(f.handles.length, 0);
  assert.equal(sounds, 0);
});

test("a custom chime stays quiet when its interactive prompt becomes visible before acknowledgement", async () => {
  let sounds = 0;
  const f = fixture({ focused: false, event: null, prepareSound: async () => ({ silent: true, play: async () => { sounds++; } }) });
  const pending = f.show({ ...notice, kind: "interactive" });
  await Promise.resolve();
  f.view.windowFocused = true;
  f.handles[0].emit("show");
  await pending;
  await Promise.resolve();
  assert.equal(f.handles[0].closed, true);
  assert.equal(sounds, 0);
});

test("custom playback keeps a live eligibility guard after its native acknowledgement", async () => {
  let guard, started;
  const playing = new Promise(resolve => { started = resolve; });
  const f = fixture({ focused: false, prepareSound: async () => ({ silent: true, play: async eligible => { guard = eligible; started(); } }) });
  await f.show({ ...notice, kind: "interactive" });
  await playing;
  assert.equal(guard(), true);
  f.dismissInteractive(notice.id);
  assert.equal(guard(), false);
});
