import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const topmost = await import("../electron/main/window-topmost.ts");

// Windows drops a window to the bottom of the normal band when its topmost bit
// is cleared. That is exactly the reported symptom: the app takes focus but
// renders behind every other window. Releasing a pin therefore has to hand the
// Z-order back explicitly, and the pin has to carry an explicit layer so it
// also clears full-screen windows.
function stubWindow({ pinned = false, platform } = {}) {
  const calls = [];
  const window = {
    isDestroyed: () => false,
    isMinimized: () => false,
    isAlwaysOnTop: () => pinned,
    restore: () => calls.push(["restore"]),
    focus: () => calls.push(["focus"]),
    moveTop: () => calls.push(["moveTop"]),
    setAlwaysOnTop: (value, level) => {
      calls.push(["setAlwaysOnTop", value, level]);
      pinned = value;
    },
  };
  return { window, calls, get pinned() { return pinned; } };
}

function onPlatform(platform, run) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  try {
    Object.defineProperty(process, "platform", { ...descriptor, value: platform });
    return run();
  } finally {
    Object.defineProperty(process, "platform", descriptor);
  }
}

test("pinning uses an explicit topmost layer on Windows", () => {
  const fake = stubWindow();
  const pinned = onPlatform("win32", () => topmost.toggleMainWindowPinned(fake.window));
  assert.equal(pinned, true);
  const write = fake.calls.find(([name]) => name === "setAlwaysOnTop");
  assert.deepEqual(write, ["setAlwaysOnTop", true, "screen-saver"]);
});

for (const platform of ["darwin", "linux"]) {
  test(`pinning keeps the floating layer on ${platform}`, () => {
    const fake = stubWindow();
    onPlatform(platform, () => topmost.toggleMainWindowPinned(fake.window));
    const write = fake.calls.find(([name]) => name === "setAlwaysOnTop");
    assert.deepEqual(write, ["setAlwaysOnTop", true, "floating"]);
    assert.equal(topmost.isMainWindowPinned(fake.window), true);
  });
}

test("releasing a pin restores the Z-order inside the normal band", () => {
  const fake = stubWindow();
  topmost.toggleMainWindowPinned(fake.window); // pin on
  fake.calls.length = 0;
  const pinned = topmost.toggleMainWindowPinned(fake.window); // pin off
  assert.equal(pinned, false);
  assert.deepEqual(fake.calls[0], ["setAlwaysOnTop", false, undefined]);
  // This is the regression: without a raise the window stays behind every
  // other app even though it owns the foreground.
  assert.ok(
    fake.calls.some(([name]) => name === "moveTop"),
    "releasing a pin must re-raise the window",
  );
});

test("applyMainWindowPinned never leaves an unpinned window stranded", () => {
  const fake = stubWindow();
  topmost.applyMainWindowPinned(fake.window);
  assert.deepEqual(fake.calls[0], ["setAlwaysOnTop", false, undefined]);
  assert.ok(fake.calls.some(([name]) => name === "moveTop"));
});

test("applyMainWindowPinned preserves an explicit user pin", () => {
  const fake = stubWindow();
  topmost.toggleMainWindowPinned(fake.window); // user pinned it
  fake.calls.length = 0;
  topmost.applyMainWindowPinned(fake.window);
  const write = fake.calls.find(([name]) => name === "setAlwaysOnTop");
  assert.equal(write[1], true);
  assert.equal(write[2], process.platform === "win32" ? "screen-saver" : "floating");
});

test("a destroyed window is never touched", () => {
  let touched = 0;
  const window = {
    isDestroyed: () => true,
    isMinimized: () => false,
    isAlwaysOnTop: () => false,
    setAlwaysOnTop: () => { touched += 1; },
    moveTop: () => { touched += 1; },
    focus: () => { touched += 1; },
    restore: () => { touched += 1; },
  };
  assert.throws(() => topmost.toggleMainWindowPinned(window), /unavailable/);
  topmost.applyMainWindowPinned(window);
  assert.equal(touched, 0);
});
