import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import ts from "typescript";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const guestContract = await import("../electron/shared/work-panel-guests.ts");
const source = ts.transpileModule(readFileSync(new URL(
  "../src/components/workpanel/WorkPanelGuestHost.tsx", import.meta.url,
), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const owner = (sessionId = "A", tabId = "browser") => ({ sessionId, tabId });
const bounds = { x: 700, y: 70, width: 600, height: 830 };
const page = (id = "page-A", owning = owner(), extra = {}) => ({
  id, owner: owning, partition: "fixture", src: `about:blank#${id}`, bounds, visible: true, layer: "page", ...extra,
});

/** Real document-lifetime guest host; only DOM, IPC and the clock are external fakes. */
function fixture() {
  let now = 0, revision = 0, changed, onMutation, sequence = 0, managed = true;
  const timers = new Map(), frames = new Map(), events = new Map();
  class Element {
    style = {}; dataset = {}; children = []; attributes = new Map();
    constructor(kind) { this.kind = kind; }
    append(element) { element.parent = this; this.children.push(element); }
    remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
    setAttribute(key, value) { this.attributes.set(key, value); }
    contains(element) { return this.children.includes(element); }
    matches(selector) { return selector.includes(".work-panel") && this.kind === "panel"; }
    closest() { return this.kind === "panel" ? this : this.parent?.closest() ?? null; }
    querySelector(selector) {
      return selector === ".work-panel-viewport" ? viewport
        : selector === ".work-plugin-view-surface" ? surface : null;
    }
    getAnimations() { return []; }
  }
  let panel = new Element("panel"), surface;
  const viewport = new Element("viewport");
  viewport.getBoundingClientRect = () => ({ ...bounds, top: 70, left: 700, right: 1300, bottom: 900 });
  const body = new Element("body");
  const document = {
    body, createElement: kind => new Element(kind), addEventListener() {},
    querySelector: selector => selector === ".app-shell" ? (managed ? {} : null) : selector === ".work-panel" ? panel : null,
  };
  function mark(owning) {
    surface = owning ? new Element("surface") : null;
    if (surface) { surface.parent = panel; surface.dataset.guestSession = owning.sessionId ?? ""; surface.dataset.guestTab = owning.tabId; }
  }
  mark(owner());
  const exports = {};
  const scope = {
    require: id => id === "react" ? { useEffect() {} } : id.includes("work-panel-guests") ? guestContract
      : { IPC: { event: { workPanelGuestsChanged: "changed" }, invoke: { workPanelGuestsGet: "get" } } },
    exports, document, Element, performance: { now: () => now },
    window: { piDesktop: { workPanelGuestBackend: "webview", on(_event, listener) { changed = listener; }, invoke: () => new Promise(() => {}) },
      addEventListener: (event, listener) => events.set(event, listener) },
    getComputedStyle: () => ({ opacity: "1" }), innerWidth: 1400, innerHeight: 1000,
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { constructor(listener) { onMutation = listener; } observe() {} },
    requestAnimationFrame: callback => { frames.set(++sequence, callback); return sequence; },
    cancelAnimationFrame: id => frames.delete(id),
    setTimeout: (callback, delay) => { timers.set(++sequence, { callback, at: now + delay }); return sequence; },
    clearTimeout: id => timers.delete(id),
  };
  new Function(...Object.keys(scope), source)(...Object.values(scope));
  exports.startWorkPanelGuestHost();
  const mutate = target => onMutation([{ type: "attributes", target }]);
  return {
    publish(guests) { changed({ revision: ++revision, guests }); },
    exit() { panel.dataset.exiting = 'true'; mutate(panel); },
    hide() { const previous = panel; panel = null; mutate(previous); },
    show(owning = owner()) { panel = new Element("panel"); mark(owning); mutate(panel); },
    switchTo(owning) { mark(owning); mutate(panel); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); }
    },
    guest: id => body.children[0].children.find(element => element.attributes.get("data-guest-id") === id),
    get timerCount() { return timers.size; },
    get host() { return body.children[0]; },
    unmanaged() { managed = false; },
  };
}

test("a blocked visible guest is distinct from a retained background page", () => {
  const f = fixture(); f.publish([page(), page("page-B", owner("B"))]);
  f.exit();
  assert.equal(f.guest("page-A").dataset.inputBlocked, "true");
  assert.equal(f.guest("page-A").dataset.backgroundGuest, "false");
  assert.equal(f.guest("page-B").dataset.backgroundGuest, "true");
  f.hide();
  assert.equal(f.guest("page-A").dataset.backgroundGuest, "true");
});

const hidden = element => {
  assert.equal(element.style.opacity, "0");
  assert.equal(element.style.pointerEvents, "none");
  assert.equal(element.dataset.inputBlocked, "true");
  assert.equal(element.style.visibility, "visible", "keep Chromium's retained paint surface attached");
};

test("returning to a subagent, file or launcher immediately hides both stale browser layers", () => {
  for (const collapsed of [false, true]) {
    const f = fixture();
    f.publish([page(), page("chrome-A", owner(), { layer: "plugin" })]);
    const elements = [f.guest("page-A"), f.guest("chrome-A")];
    assert.ok(elements.every(element => element.style.opacity === "1"));
    if (collapsed) f.hide();
    f.show(null);
    elements.forEach(hidden);
    assert.equal(f.host.style.opacity, "1", "the renderer's subagent body remains on screen");
    assert.equal(f.timerCount, 0);
  }
});

test("another conversation or tab cannot inherit a visible snapshot or its restoration grace", () => {
  for (const next of [owner("B"), owner("A", "second-browser")]) {
    const f = fixture();
    f.publish([page()]); f.hide(); f.show(next);
    hidden(f.guest("page-A"));
    f.publish([page(), page("page-next", next)]);
    hidden(f.guest("page-A"));
    assert.equal(f.guest("page-next").style.opacity, "1");
    assert.equal(f.guest("page-next").style.pointerEvents, "auto");
  }
});

test("same-owner restore retains the guest and expires without another mutation or IPC event", () => {
  const f = fixture(); f.publish([page()]);
  const element = f.guest("page-A");
  f.hide(); f.publish([page("page-A", owner(), { visible: false, bounds: { x: 0, y: 0, width: 0, height: 0 } })]);
  f.show();
  assert.equal(f.guest("page-A"), element);
  assert.equal(element.style.opacity, "1");
  assert.equal(element.style.width, "600px");
  f.advance(1499); assert.equal(element.style.opacity, "1");
  f.advance(1); hidden(element);
  assert.equal(f.timerCount, 0);
  f.publish([page()]); assert.equal(element.style.opacity, "1");
  assert.equal(element.attributes.get("src"), "about:blank#page-A");
});

test("switching to subagent during grace cancels its timer and cannot resurrect the page", () => {
  const f = fixture(); f.publish([page()]); f.hide();
  f.publish([page("page-A", owner(), { visible: false })]); f.show();
  assert.equal(f.guest("page-A").style.opacity, "1");
  f.switchTo(null); hidden(f.guest("page-A"));
  assert.equal(f.timerCount, 0);
  f.advance(2000); hidden(f.guest("page-A"));
});

test("managed panels reject unowned guests and never widen a restore to an unseen guest", () => {
  const f = fixture();
  f.publish([page("unowned", undefined, { owner: undefined })]); hidden(f.guest("unowned"));
  f.publish([page()]); f.hide();
  f.publish([page("page-A", owner(), { visible: false }), page("unseen", owner(), { visible: false })]);
  f.show();
  assert.equal(f.guest("page-A").style.opacity, "1"); hidden(f.guest("unseen"));
});

test("disposing a guest during restoration removes its retained element", () => {
  const f = fixture(); f.publish([page()]); f.hide();
  f.publish([page("page-A", owner(), { visible: false })]); f.show();
  f.publish([]); assert.equal(f.guest("page-A"), undefined);
  f.advance(2000); assert.equal(f.guest("page-A"), undefined);
});
