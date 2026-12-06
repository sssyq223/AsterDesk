import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { createNativeNotificationDelivery } from "../electron/main/native-notification-delivery.ts";
import { shouldShowNativeNotification } from "../electron/main/notification-policy.ts";

const notice = { id: "n1", sessionId: "s1", kind: "task", title: "Done", body: "Open the result" };
function fixture(options = {}) {
  const handles = [], logs = [], activations = [];
  const delivery = createNativeNotificationDelivery({
    supported: () => options.supported !== false,
    allowed: input => shouldShowNativeNotification({ ...input, viewingSessionId: "s1", windowVisible: true, windowFocused: true }),
    create: input => {
      if (options.constructThrows) throw new Error("failed");
      const handle = new EventEmitter();
      handle.options = input;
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
  return { ...delivery, handles, logs, activations };
}

test("a focused current task uses header branding only and retains sound", async () => {
  const f = fixture();
  assert.deepEqual(await f.show(notice), { shown: true });
  assert.equal(Object.hasOwn(f.handles[0].options, "icon"), false);
  assert.equal(f.handles[0].options.silent, false);
  assert.deepEqual(f.logs.map(x => x.event), ["notification.requested", "notification.shown"]);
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
