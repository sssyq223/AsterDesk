// Semantic actions over the protocol channel.
//
// The session is stubbed here on purpose: what matters is the decision logic and the
// exact CDP calls it makes, and a real browser cannot tell us that a missing target
// reports target_not_found instead of throwing.

const test = require("node:test");
const assert = require("node:assert/strict");

const dom = require("../dom-actions");

function fakeSession(inventory, { activeValue = null } = {}) {
  const calls = [];
  return {
    calls,
    async evaluate(expression) {
      calls.push({ kind: "evaluate", expression });
      if (/document.activeElement/.test(expression)) return activeValue;
      return inventory;
    },
    async send(method, params) {
      calls.push({ kind: "send", method, params });
      return {};
    },
  };
}

const inventory = {
  url: "orpheus://orpheus/pub/app.html",
  title: "网易云音乐",
  // Shaped exactly like the real inventory: every node carries the ref it was
  // reported with and the strategy that found it.
  nodes: [
    { ref: "app:btn_pc_playall", source: "app", oid: "btn_pc_playall", tag: "button", role: "", label: "播放", x: 484, y: 1221, w: 67, h: 28, visible: true, enabled: true },
    { ref: "app:btn_pc_playlist_play", source: "app", oid: "btn_pc_playlist_play", tag: "button", role: "", label: "", x: 0, y: 0, w: 0, h: 0, visible: false, enabled: true },
    { ref: "role:0|search", source: "role", oid: "", tag: "div", role: "searchbox", label: "search", x: 132, y: 28, w: 258, h: 36, visible: true, enabled: true },
    { ref: "app:cell_pc_search_nav_bar", source: "app", oid: "cell_pc_search_nav_bar", tag: "div", role: "", label: "", x: 132, y: 28, w: 258, h: 36, visible: true, enabled: true },
    { ref: "app:cell_pc_song#0", source: "app", oid: "cell_pc_song", tag: "div", role: "", label: "first", x: 10, y: 10, w: 40, h: 20, visible: true, enabled: true },
    { ref: "app:cell_pc_song#1", source: "app", oid: "cell_pc_song", tag: "div", role: "", label: "second", x: 20, y: 40, w: 40, h: 20, visible: true, enabled: true },
    { ref: "app:btn_disabled", source: "app", oid: "btn_disabled", tag: "button", role: "", label: "", x: 5, y: 5, w: 10, h: 10, visible: true, enabled: false },
    // The wrapper whose text merely begins with the same words. Matching it clicked
    // the middle of the page and reported success.
    { ref: "app:page_result", source: "app", oid: "page_result", tag: "div", role: "", label: "播放列表里的全部内容", x: 600, y: 400, w: 780, h: 660, visible: true, enabled: true },
  ],
};

test("a click is dispatched as a real pointer sequence at the element centre", async () => {
  const session = fakeSession(inventory);
  const result = await dom.clickOid(session, "btn_pc_playall", { settleMs: 0 });
  assert.equal(result.ok, true);
  assert.equal(result.code, "clicked");
  assert.equal(result.node.x, 484);
  assert.equal(result.node.y, 1221);

  const types = session.calls.filter((call) => call.kind === "send").map((call) => call.params.type);
  assert.deepEqual(types, ["mouseMoved", "mousePressed", "mouseReleased"]);
  const press = session.calls.find((call) => call.params?.type === "mousePressed");
  assert.deepEqual({ x: press.params.x, y: press.params.y, button: press.params.button }, { x: 484, y: 1221, button: "left" });
});

test("the inventory expression reports both coordinates for every node", () => {
  // A missing y made every protocol click throw "Invalid parameters" from CDP, and
  // the failure looked like a connection problem, not a coordinate one.
  const expression = dom.inventoryExpression();
  assert.match(expression, /x: Math\.round\(rect\.left \+ rect\.width \/ 2\)/);
  assert.match(expression, /y: Math\.round\(rect\.top \+ rect\.height \/ 2\)/);
  assert.equal((expression.match(/x: Math\.round/g) || []).length, 1, "x must not be declared twice");
});

test("a resolved node always carries a usable click point", () => {
  const node = dom.resolveTarget(inventory, { name: "播放" });
  assert.equal(Number.isFinite(node.x), true);
  assert.equal(Number.isFinite(node.y), true);
});

test("a hidden element is not clickable, even if it is in the inventory", async () => {
  const session = fakeSession(inventory);
  const result = await dom.clickOid(session, "btn_pc_playlist_play", { settleMs: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_not_found", "a zero-size control is not a target");
  assert.equal(session.calls.filter((call) => call.kind === "send").length, 0, "nothing is dispatched");
});

test("a disabled element reports why instead of being clicked", async () => {
  const session = fakeSession(inventory);
  const result = await dom.clickOid(session, "btn_disabled", { settleMs: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_disabled");
  assert.equal(session.calls.filter((call) => call.kind === "send").length, 0);
});

test("an unknown target lists what is reachable so the caller can correct itself", async () => {
  const session = fakeSession(inventory);
  const result = await dom.clickTarget(session, "btn_does_not_exist", { settleMs: 0 });
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_not_found");
  assert.deepEqual(result.target, { oid: "btn_does_not_exist" });
  const labels = result.available.map((entry) => entry.label);
  assert.ok(labels.includes("播放"), "the corrected list is by name, not by id");
  assert.ok(labels.includes("first"));
  assert.ok(!result.available.some((entry) => entry.ref.includes("btn_pc_playlist_play")),
    "hidden controls are not offered");
});

test("a target can be found by role and name instead of an app id", async () => {
  const session = fakeSession(inventory);
  const byName = await dom.clickTarget(session, { name: "播放" }, { settleMs: 0 });
  assert.equal(byName.ok, true);
  assert.equal(byName.node.oid, "btn_pc_playall");
  const byRoleAndName = await dom.clickTarget(session, { name: "search", role: "searchbox" }, { settleMs: 0 });
  assert.equal(byRoleAndName.ok, true, "a role-scoped name reaches a control with no app id at all");
  assert.equal(byRoleAndName.node.oid, "", "it was found generically, not through the app adapter");

  const wrongRole = await dom.clickTarget(session, { name: "播放", role: "searchbox" }, { settleMs: 0 });
  assert.equal(wrongRole.ok, false, "role must match too, not just the name");
});
test("a target can be found by the ref it was reported with", async () => {
  const session = fakeSession(inventory);
  const byRef = await dom.clickTarget(session, { ref: "app:btn_pc_playall" }, { settleMs: 0 });
  assert.equal(byRef.ok, true);
  assert.equal(byRef.node.label, "播放");
});

test("matcherFor handles a bare oid and a generic target the same way", () => {
  const node = { oid: "btn_pc_playall", ref: "app:btn_pc_playall", role: "", label: "播放", source: "app", visible: true };
  assert.equal(dom.matcherFor("btn_pc_playall")(node), true);
  assert.equal(dom.matcherFor({ oid: "btn_pc_playall" })(node), true);
  assert.equal(dom.matcherFor({ name: "播" })(node), true, "names match as a substring");
  assert.equal(dom.matcherFor({ name: "暂停" })(node), false);
  assert.equal(dom.matcherFor({} )(node), true, "an empty target matches everything");
});

test("repeated ids are addressed by index", async () => {
  assert.equal(dom.findNode(inventory, "cell_pc_song", { index: 0 }).label, "first");
  assert.equal(dom.findNode(inventory, "cell_pc_song", { index: 1 }).label, "second");
  assert.equal(dom.findNode(inventory, "cell_pc_song", { index: 2 }), null);

  const session = fakeSession(inventory);
  const second = await dom.clickOid(session, "cell_pc_song", { index: 1, settleMs: 0 });
  const press = session.calls.find((call) => call.params?.type === "mousePressed");
  assert.deepEqual([press.params.x, press.params.y], [20, 40]);
  assert.equal(second.node.label, "second");
});

test("typing focuses the control first, then inserts text", async () => {
  const session = fakeSession(inventory, { activeValue: "晴天" });
  const result = await dom.typeIntoOid(session, "cell_pc_search_nav_bar", "晴天", { index: 0 });
  assert.equal(result.ok, true);
  const kinds = session.calls.map((call) => call.method || call.params?.type);
  assert.ok(kinds.indexOf("mousePressed") < kinds.indexOf("Input.insertText"),
    "focus must come from a real click, because these apps ignore synthetic focus");
  const insert = session.calls.find((call) => call.method === "Input.insertText");
  assert.equal(insert.params.text, "晴天");
  assert.equal(result.value, "晴天", "the value is read back, not assumed");
});

test("typeIntoOid can commit with Enter and reports the value either way", async () => {
  const session = fakeSession(inventory, { activeValue: "晴天" });
  await dom.typeIntoOid(session, "cell_pc_search_nav_bar", "晴天", { commitWithEnter: true });
  const keys = session.calls.filter((call) => call.method === "Input.dispatchKeyEvent").map((call) => call.params.type);
  assert.deepEqual(keys, ["rawKeyDown", "char", "keyUp"]);
});

test("typing into a missing control does not touch the page", async () => {
  const session = fakeSession(inventory);
  const result = await dom.typeIntoOid(session, "nope", "x");
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_not_found");
  assert.equal(session.calls.filter((call) => call.kind === "send").length, 0);
});

test("the inventory expression is self-contained and asks for oid from data-log", async () => {
  const expression = dom.inventoryExpression({ limit: 50 });
  assert.match(expression, /data-log/);
  assert.match(expression, /JSON\.parse/);
  assert.match(expression, /oid/);
  assert.match(expression, /limit|>= 50/);
  // A page-evaluated string must not close over Node identifiers.
  assert.doesNotMatch(expression, /require\(|process\.|module\.exports/);
});

test("readNowPlaying tolerates a page with no player markup", async () => {
  const session = {
    async evaluate() { return { title: "", artist: "", playing: false }; },
    async send() { return {}; },
  };
  const state = await dom.readNowPlaying(session);
  assert.deepEqual(Object.keys(state).sort(), ["artist", "playing", "title"]);
});

test("a name match prefers the control over the container that contains it", () => {
  // Both match "播放"; only one is a control. Picking the wrapper clicked the middle
  // of the page and reported success.
  const node = dom.resolveTarget(inventory, { name: "播放" });
  assert.equal(node.oid, "btn_pc_playall");
});

test("typing replaces what the field held instead of appending to it", async () => {
  const calls = [];
  const session = {
    async evaluate(expression) {
      if (/querySelectorAll/.test(expression)) return inventory;
      if (/setSelectionRange|selectNodeContents/.test(expression)) {
        calls.push("select-all");
        return "old query";
      }
      if (/document.activeElement/.test(expression)) return "稻香";
      return inventory;
    },
    async send(method, params) {
      calls.push(`${method}${params && params.text ? `:${params.text}` : ""}`);
      return {};
    },
  };
  const result = await dom.typeIntoTarget(session, { role: "searchbox" }, "稻香", { index: 0 });
  assert.equal(result.code, "typed");
  assert.equal(result.previous, "old query");
  assert.ok(calls.includes("select-all"), "the existing content must be selected first");
  const selectAt = calls.indexOf("select-all");
  const insertAt = calls.findIndex((call) => call.startsWith("Input.insertText"));
  assert.ok(selectAt >= 0 && selectAt < insertAt, "the selection has to happen before the insert");
});

test("the text layer embeds the request and refuses an empty one", () => {
  // The request is embedded through JSON.stringify, so a quote in the name cannot end
  // the generated string literal and turn a search into arbitrary script.
  const expression = dom.textExpression('稻"香');
  assert.ok(expression.includes(JSON.stringify('稻"香')), "the request must be JSON encoded");
  assert.ok(expression.includes("if (!want) return { found: false }"), "an empty request is refused");
});

// --- hit testing -----------------------------------------------------------
// The point of the hit test is to expose a blocked click *before* delivery, so
// the caller is never left holding a click it cannot attribute.
function hitSession(inventory, verdicts) {
  // verdicts: { [ref]: "clear" | "blocked" | "aim_miss" | "unpositioned" }
  const calls = [];
  return {
    calls,
    async evaluate(expression) {
      calls.push({ kind: "evaluate", expression });
      if (/elementFromPoint/.test(expression)) {
        const key = /OCU_REFS\.get\("([^"]*)"\)/.exec(expression);
        const v = verdicts[key ? key[1] : ""] || "clear";
        if (v === "clear") return { verdict: "clear", point: [10, 20], target: { tag: "button" } };
        if (v === "blocked") {
          return { verdict: "blocked", point: [10, 20], intended: { tag: "button" },
            blocker: { tag: "div", class: "modal-wrap", zIndex: "1000", position: "fixed",
              hit: { tag: "div", class: "modal-body" } },
            coversViewport: true, separateDocument: false };
        }
        if (v === "blocked_frame") {
          return { verdict: "blocked", point: [10, 20], intended: { tag: "button" },
            blocker: { tag: "div", class: "modal-wrap", zIndex: "1000", position: "fixed",
              hit: { tag: "iframe", class: "pay" } },
            coversViewport: true, separateDocument: true };
        }
        if (v === "aim_miss") return { verdict: "aim_miss", reason: "point_outside_target", point: [0, 0] };
        return { verdict: "unpositioned", reason: "no_geometry" };
      }
      if (/document.activeElement/.test(expression)) return null;
      return inventory;
    },
    async send(method, params) {
      calls.push({ kind: "send", method, params });
      return {};
    },
  };
}

const PLAY = { ref: "app:btn_pc_playall", name: "播放" };

test("a clear hit test clicks the point it verified", async () => {
  const session = hitSession(inventory, { "app:btn_pc_playall": "clear" });
  const result = await dom.clickTarget(session, PLAY);
  assert.equal(result.ok, true);
  assert.equal(result.node.hit_verdict, "clear");
  const press = session.calls.find((c) => c.kind === "send" && c.params && c.params.type === "mousePressed");
  assert.deepEqual([press.params.x, press.params.y], [10, 20], "clicked the verified point, not the raw centre");
});

test("a blocked click is refused, never delivered", async () => {
  const session = hitSession(inventory, { "app:btn_pc_playall": "blocked" });
  const result = await dom.clickTarget(session, PLAY);
  assert.equal(result.ok, false);
  assert.equal(result.code, "click_blocked");
  assert.equal(result.reason, "occluded");
  assert.equal(result.sent, 0);
  assert.equal(result.hit_test.coversViewport, true);
  assert.match(result.advice, /covers the whole window/);
  // Nothing was dispatched: a refusal is only useful if no click escapes.
  assert.equal(session.calls.filter((c) => c.kind === "send").length, 0);
});

test("the refusal names the layer that owns the window, not just the pixel hit", async () => {
  const session = hitSession(inventory, { "app:btn_pc_playall": "blocked" });
  const result = await dom.clickTarget(session, PLAY);
  assert.match(result.advice, /modal-wrap/);
  assert.equal(result.hit_test.blocker.hit.tag, "div");
  assert.equal(result.hit_test.blocker.position, "fixed");
});

test("a dialog in a child document says re-reading the tree is pointless", async () => {
  // A payment/login iframe is invisible to the accessibility tree, so the advice has
  // to stop the caller from re-observing the same page forever.
  const session = hitSession(inventory, { "app:btn_pc_playall": "blocked_frame" });
  const result = await dom.clickTarget(session, PLAY);
  assert.equal(result.ok, false);
  assert.equal(result.code, "click_blocked");
  assert.equal(result.hit_test.separateDocument, true);
  assert.match(result.advice, /separate document/);
  assert.match(result.advice, /re-reading the tree/);
  // The plugin must not tell the caller where to click: a guessed dismiss target is
  // a recommendation, and a wrong one sends it to click something else entirely.
  assert.doesNotMatch(result.advice, /\(\d+, \d+\)/);
  assert.equal(session.calls.filter((c) => c.kind === "send").length, 0);
});

test("aiming outside the element is named as a aiming problem, not a block", async () => {
  const session = hitSession(inventory, { "app:btn_pc_playall": "aim_miss" });
  const result = await dom.clickTarget(session, PLAY);
  assert.equal(result.ok, false);
  assert.equal(result.code, "click_blocked");
  assert.equal(result.reason, "point_outside_target");
  assert.match(result.advice, /coordinates are wrong/);
  assert.equal(session.calls.filter((c) => c.kind === "send").length, 0);
});

test("an element with no box on screen is not clicked either", async () => {
  const session = hitSession(inventory, { "app:btn_pc_playall": "unpositioned" });
  const result = await dom.clickTarget(session, PLAY);
  assert.equal(result.ok, false);
  assert.equal(result.code, "target_unpositioned");
  assert.equal(session.calls.filter((c) => c.kind === "send").length, 0);
});

test("no hit test available still clicks, and says it was unchecked", async () => {
  const session = {
    async evaluate(expression) { return /document.activeElement|elementFromPoint/.test(expression) ? null : inventory; },
    async send() { return {}; },
  };
  const result = await dom.clickTarget(session, PLAY);
  assert.equal(result.ok, true);
  assert.equal(result.node.hit_verdict, "unchecked");
});