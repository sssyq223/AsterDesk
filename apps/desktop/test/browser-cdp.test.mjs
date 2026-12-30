import { readMainSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { EventEmitter } from "node:events";
import ts from "typescript";

const cdpSource = readFileSync(
  resolve("electron/main/browser-cdp.ts"),
  "utf8",
);
const hostSource = readFileSync(
  resolve("electron/main/browser-host.ts"),
  "utf8",
);
const paneSource = readFileSync(
  resolve("electron/main/browser-view.ts"),
  "utf8",
);

function loadClickModule(file, imports = {}) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function("require", "module", "exports", code)(name => {
    assert.ok(name in imports, `Unexpected dependency: ${name}`);
    return imports[name];
  }, module, module.exports);
  return module.exports;
}
const { BrowserCdp } = loadClickModule("../electron/main/browser-cdp.ts", {
  "./browser-automation": loadClickModule("../electron/main/browser-automation.ts"),
  "./browser-cdp-connection": loadClickModule("../electron/main/browser-cdp-connection.ts"),
  "./browser-pointer-travel": loadClickModule("../electron/main/browser-pointer-travel.ts"),
  "./agent-accent": { currentAgentCursor: () => ({ fill: "#123456" }), onAgentCursorChanged: () => () => {} },
  "./agent-cursor": loadClickModule("../electron/main/agent-cursor.ts", {
    "../../../../plugins/computer-use/cursor-style.json": {
      default: JSON.parse(readFileSync(new URL("../../../plugins/computer-use/cursor-style.json", import.meta.url), "utf8")),
    },
  }),
});

async function clickFixture(mode = "foreground") {
  const wc = new EventEmitter();
  const debuggerSession = new EventEmitter();
  let attached = false;
  let document = 0;
  const sent = [];
  Object.assign(debuggerSession, {
    isAttached: () => attached,
    attach: () => { attached = true; },
    detach: () => { attached = false; debuggerSession.emit("detach"); },
    sendCommand: async (method, params) => {
      sent.push({ method, params, document });
      if (method === "Accessibility.getFullAXTree") return {
        nodes: [{ nodeId: "1", backendDOMNodeId: 42, role: { value: "button" }, name: { value: "Submit" } }],
      };
      if (method === "DOM.resolveNode") return { object: { objectId: "button-42" } };
      if (method === "DOM.getBoxModel") return { model: { content: [10, 20, 110, 20, 110, 60, 10, 60] } };
      if (method === "Runtime.callFunctionOn") return { result: { value: { x: 60, y: 40 } } };
      return {};
    },
  });
  Object.assign(wc, {
    id: 101, debugger: debuggerSession, isDestroyed: () => false,
    isFocused: () => mode === "foreground", getURL: () => `https://fixture.test/${document}`,
    getTitle: () => "Click fixture",
    hostWebContents: { isDestroyed: () => false, executeJavaScript: async () => mode === "foreground" ? "focused" : "background" },
  });
  const cdp = new BrowserCdp(undefined, undefined, () => mode === "native-background", () => mode === "synthetic-background");
  const snapshot = await cdp.snapshot(wc);
  const uid = [...snapshot.labels.keys()][0];
  sent.length = 0;
  return {
    wc, cdp, uid, sent,
    navigate(event = "did-navigate") { document++; wc.emit(event); },
    async close() { await cdp.detach(); },
  };
}

function pauseClickAwait(target, key, match = () => true) {
  const original = target[key];
  const entered = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  target[key] = async (...args) => {
    if (!match(...args)) return original(...args);
    target[key] = original;
    const result = await original(...args);
    entered.resolve();
    await resumed.promise;
    return result;
  };
  return { entered: entered.promise, resume: resumed.resolve };
}

const clickBoundaries = [
  ["initial focus", "focus", 1],
  ["scroll", "command", "DOM.scrollIntoViewIfNeeded"],
  ["node resolution", "command", "DOM.resolveNode"],
  ["actionability", "command", "Runtime.callFunctionOn"],
  ["object release", "command", "Runtime.releaseObject"],
  ["box model", "command", "DOM.getBoxModel"],
  ["press focus", "focus", 2],
  ["release focus", "focus", 3],
  ["press acknowledgement", "command", "Input.dispatchMouseEvent"],
  ["native background initial focus", "native-focus", 1],
  ["native background press focus", "native-focus", 2],
  ["native background release focus", "native-focus", 3],
  ["in-page box model", "in-page", "DOM.getBoxModel"],
];
for (const [name, kind, boundary] of clickBoundaries) {
  test(`UID click rejects navigation during ${name} without input in the new document`, { timeout: 5000 }, async () => {
    const fixture = await clickFixture(kind === "native-focus" ? "native-background" : "foreground");
    const { wc, cdp, uid, sent } = fixture;
    let count = 0;
    const gate = kind === "focus"
      ? pauseClickAwait(wc.hostWebContents, "executeJavaScript", () => ++count === boundary)
      : pauseClickAwait(wc.debugger, "sendCommand", method => kind === "native-focus"
        ? method === "Emulation.setFocusEmulationEnabled" && ++count === boundary
        : method === boundary);
    try {
      const pending = cdp.click(wc, uid);
      const rejected = assert.rejects(pending, { code: "UNAVAILABLE" });
      await gate.entered;
      fixture.navigate(kind === "in-page" ? "did-navigate-in-page" : "did-navigate");
      gate.resume();
      await rejected;
      assert.deepEqual(sent.filter(call => call.method.startsWith("Input.") && call.document > 0), []);
    } finally { gate.resume(); await fixture.close(); }
  });
}

for (const mode of ["foreground", "native-background"]) {
  test(`snapshot UID click succeeds with ${mode} input and retains its label and cursor feedback`, async () => {
    const fixture = await clickFixture(mode);
    const { wc, cdp, uid, sent } = fixture;
    try {
      cdp.setAgentActive(wc, true);
      let beforePress = 0;
      const result = await cdp.click(wc, uid, () => { beforePress++; });
      assert.deepEqual(result, { x: 60, y: 40, label: 'button "Submit"' });
      assert.equal(beforePress, 1);
      assert.deepEqual(sent.filter(call => call.method.startsWith("Input.")).map(call => call.params), [
        { type: "mousePressed", x: 60, y: 40, button: "left", buttons: 1, clickCount: 1, pointerType: "mouse" },
        { type: "mouseReleased", x: 60, y: 40, button: "left", buttons: 0, clickCount: 1, pointerType: "mouse" },
      ]);
      assert.ok(sent.some(call => call.method === "Runtime.evaluate" && call.params.expression.includes('cursor.style.left = "60px"')));
      if (mode === "native-background") assert.ok(sent.some(call => call.method === "Emulation.setFocusEmulationEnabled" && call.params.enabled));
    } finally { await fixture.close(); }
  });
}

test("UID click rechecks its document after the before-press callback", async () => {
  const fixture = await clickFixture();
  try {
    await assert.rejects(fixture.cdp.click(fixture.wc, fixture.uid, () => fixture.navigate()), { code: "UNAVAILABLE" });
    assert.deepEqual(fixture.sent.filter(call => call.method.startsWith("Input.")), []);
  } finally { await fixture.close(); }
});

test("UID click retains focus failure semantics after awaiting host focus", async () => {
  const fixture = await clickFixture();
  const gate = pauseClickAwait(fixture.wc.hostWebContents, "executeJavaScript");
  try {
    const rejected = assert.rejects(fixture.cdp.click(fixture.wc, fixture.uid), { code: "BROWSER_INPUT_FOCUS_FAILED" });
    await gate.entered;
    fixture.wc.isFocused = () => false;
    gate.resume();
    await rejected;
    assert.deepEqual(fixture.sent.filter(call => call.method.startsWith("Input.")), []);
  } finally { gate.resume(); await fixture.close(); }
});

function clampGuestBounds(view, hole) {
  const x = Math.max(view.x, view.x + hole.x);
  const y = Math.max(view.y, view.y + hole.y);
  const right = Math.min(view.x + view.width, view.x + hole.x + hole.width);
  const bottom = Math.min(view.y + view.height, view.y + hole.y + hole.height);
  const width = Math.floor(right - x);
  const height = Math.floor(bottom - y);
  if (width < 1 || height < 1) return null;
  return { x: Math.floor(x), y: Math.floor(y), width, height };
}

function flattenAxTree(nodes) {
  const byId = new Map();
  for (const node of nodes) {
    if (typeof node.nodeId === "string") byId.set(node.nodeId, node);
  }
  const childIds = new Set();
  for (const node of nodes) {
    for (const id of node.childIds ?? []) childIds.add(id);
  }
  const roots = nodes.filter(
    (node) => typeof node.nodeId === "string" && !childIds.has(node.nodeId),
  );
  const uids = new Map();
  const lines = [];
  let next = 1;
  const walk = (node, depth) => {
    if (!node.ignored) {
      const role = node.role?.value?.trim() || "Generic";
      const name = node.name?.value?.trim() ?? "";
      const uid = `e${next}`;
      next += 1;
      if (typeof node.backendDOMNodeId === "number") uids.set(uid, node.backendDOMNodeId);
      const label = name ? `${role} ${JSON.stringify(name)}` : role;
      lines.push(`${"  ".repeat(depth)}- ${uid} ${label}`);
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) walk(child, node.ignored ? depth : depth + 1);
    }
  };
  for (const root of roots) walk(root, 0);
  return { tree: lines.join("\n") || "(empty)", uids };
}

test("CDP allowlist denies cookies, storage, and target methods", () => {
  assert.match(cdpSource, /Page\.captureScreenshot/);
  assert.match(cdpSource, /Accessibility\.getFullAXTree/);
  assert.doesNotMatch(cdpSource, /Network\.getAllCookies/);
  assert.doesNotMatch(cdpSource, /Network\.setCookie/);
  assert.doesNotMatch(cdpSource, /Storage\./);
  assert.doesNotMatch(cdpSource, /"Target\./);
  assert.doesNotMatch(cdpSource, /Fetch\./);
  assert.doesNotMatch(cdpSource, /Page\.navigate/);
  assert.match(cdpSource, /CDP method not allowed/);
});

test("guest bounds are clamped to the plugin view rect", () => {
  assert.match(hostSource, /export function clampGuestBounds/);
  const view = { x: 400, y: 40, width: 360, height: 600 };
  const hole = { x: 0, y: 36, width: 360, height: 564 };
  assert.deepEqual(clampGuestBounds(view, hole), {
    x: 400,
    y: 76,
    width: 360,
    height: 564,
  });
  assert.equal(
    clampGuestBounds(view, { x: -80, y: -10, width: 900, height: 20 })?.x,
    400,
  );
  assert.equal(clampGuestBounds(view, { x: 0, y: 700, width: 10, height: 10 }), null);
});

test("snapshot uids are stable eN handles mapped to backend nodes", () => {
  assert.match(cdpSource, /unknown or stale uid/);
  const { tree, uids } = flattenAxTree([
    {
      nodeId: "1",
      role: { value: "WebArea" },
      childIds: ["2"],
    },
    {
      nodeId: "2",
      role: { value: "button" },
      name: { value: "Submit" },
      backendDOMNodeId: 42,
    },
  ]);
  assert.match(tree, /- e1 WebArea/);
  assert.match(tree, /- e2 button "Submit"/);
  assert.equal(uids.get("e2"), 42);
});

test("CDP clicks preserve existing focus and dispatch target-local mouse input", () => {
  assert.doesNotMatch(cdpSource, /(?:wc|guest|this)\.focus\(\);/);
  assert.match(cdpSource, /Page\.bringToFront/);
  assert.match(cdpSource, /type: "mousePressed"[\s\S]*?buttons: 1[\s\S]*?pointerType: "mouse"/);
  assert.match(cdpSource, /type: "mouseReleased"[\s\S]*?buttons: 0[\s\S]*?pointerType: "mouse"/);
  assert.match(cdpSource, /__asterdesk_ai_pointer/);
  assert.match(cdpSource, /Runtime\.evaluate/);
});

test("the agent cursor is a persistent presence marker, not a click flash", () => {
  // A bare highlight ring reads as "something changed here", not "the agent is
  // driving this page". The cursor follows active browser operations; a retained
  // idle debugger must not make the tab look agent-controlled.
  assert.match(cdpSource, /createElementNS\("http:\/\/www\.w3\.org\/2000\/svg", "svg"\)/);
  assert.match(cdpSource, /__asterdesk_ai_click_ripple/);
  assert.match(cdpSource, /__asterdesk_ai_cursor_press/);
  assert.match(cdpSource, /pointer-events:none/);
  assert.doesNotMatch(cdpSource, /chip\.textContent|__asterdesk_ai_chip/);
});

test("active presence survives navigation but idle connections do not reinstall it", () => {
  assert.match(cdpSource, /this\.attachedGuest === wc && this\.activeGuest === wc/);
  assert.match(cdpSource, /void this\.installPointer\(wc\)/);
  assert.match(cdpSource, /void this\.removePointer\(wc\)/);
  assert.match(cdpSource, /this\.onGuestNavigate = \(\) => \{/);
  assert.match(cdpSource, /wc\.on\("did-navigate", this\.onGuestNavigate\)/);
  assert.match(cdpSource, /wc\.on\("did-navigate-in-page", this\.onGuestNavigate\)/);
});

test("clicking moves the existing cursor instead of respawning it", () => {
  // A move keeps the same element, so the arrow glides to the new target
  // rather than blinking out and back in at a new spot.
  assert.match(cdpSource, /private async movePointer\(/);
  assert.match(cdpSource, /await this\.movePointer\(wc, x, y\)/);
  assert.match(cdpSource, /const cursor = ensurePointer\(\)/);
  assert.match(cdpSource, /onAgentCursorChanged/);
  assert.doesNotMatch(cdpSource, /cursor\.remove\(\);\s*\n\s*ripple\.remove\(\);/);
});

test("a click reports which element it hit", () => {
  // `click e12` is unreadable; the snapshot keeps `role "name"` per uid and the
  // click hands it back so the transcript can name the control.
  assert.match(cdpSource, /private labels = new Map<string, string>\(\)/);
  assert.match(cdpSource, /labels\.set\(uid, label\)/);
  assert.match(cdpSource, /return \{ x: Math\.round\(x\), y: Math\.round\(y\), label \}/);
});

test("browser state is bound to the selected work-panel tab", () => {
  assert.match(hostSource, /chromeTabId/);
  assert.match(hostSource, /setChromeSession\(sessionId: string \| undefined, tabId\?: string\)/);
  assert.match(paneSource, /setTabId\(tabId: string \| undefined, owner\?: WorkPanelGuestOwner\)/);
  assert.match(paneSource, /this\.activeOwner = owner \?\? \(changed \? entry\?\.view\.owner : this\.activeOwner\)/);
});

test("visible guest reasserts native z-order when its bounds change", () => {
  // Every live tab owns a guest, so the visible one is whichever entry the
  // active tab points at; re-adding it keeps the guest above plugin chrome.
  assert.match(
    paneSource,
    /const entry = this\.activeEntry\(\);\s*if \(entry && this\.visible\) \{[\s\S]*?this\.attach\(\);/,
  );
  assert.match(paneSource, /Re-add the guest here as well as updating its bounds/);
  // Bounds are reported continuously by the plugin surface. Reattaching must
  // preserve z-order without stealing keyboard focus from the user's control.
  assert.doesNotMatch(paneSource, /webContents\.focus\(\)/);
});

const runtimeSource = readFileSync(
  resolve("electron/main/plugin-runtime.ts"),
  "utf8",
);
const mainSource = readMainSourceSync();
const browserPluginSource = readFileSync(
  resolve("resources/plugins/pi.browser/main.js"),
  "utf8",
);

test("browser actions return the next accessibility tree without an extra model turn", () => {
  assert.match(browserPluginSource, /snapshotAfter/);
  assert.match(browserPluginSource, /click and fill return a fresh accessibility snapshot/i);
  assert.match(browserPluginSource, /await pi\.browser\.click\([\s\S]*?await pi\.browser\.snapshot\(\)/);
  assert.match(browserPluginSource, /await pi\.browser\.fill\([\s\S]*?await pi\.browser\.snapshot\(\)/);
  assert.match(browserPluginSource, /snapshotError/);
});

test("in-flight tool.execute session survives the child host-api round trip", () => {
  assert.match(runtimeSource, /private readonly toolInvocations = new PluginToolInvocations/);
  assert.match(runtimeSource, /toolInvocations\.begin\(target/);
  assert.match(runtimeSource, /invocationId: invocation\.id/);
  assert.match(runtimeSource, /this\.browserSessionId\(pluginId\)/);
});

test("legacy renderer browser IPC cannot place an unclamped guest", () => {
  const bounds = mainSource.slice(mainSource.indexOf("IPC.invoke.browserSetBounds"));
  const body = bounds.slice(0, bounds.indexOf("\n  handle("));
  assert.doesNotMatch(body, /browserPane\.setBounds/);
  assert.match(body, /Plugin chrome owns the clamped hole/);
  const visible = mainSource.slice(mainSource.indexOf("IPC.invoke.browserSetVisible"));
  const visibleBody = visible.slice(0, visible.indexOf("\n  handle("));
  assert.match(visibleBody, /plugins\.getLoaded\(BROWSER_PLUGIN_ID\)/);
  assert.doesNotMatch(visibleBody, /browserPane\.setVisible/);
});
