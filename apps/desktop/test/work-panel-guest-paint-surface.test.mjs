import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const host = read("../src/components/workpanel/WorkPanelGuestHost.tsx");

/**
 * A guest `<webview>` that leaves the compositor surface set — even for a single
 * frame — repaints as a bare window background and then needs seconds to
 * recover. Switching sessions unmounts the work panel, so the dock must hide
 * around the guests instead of detaching them.
 */
test("dock presence never detaches a guest paint surface", () => {
  assert.match(host, /element\.style\.visibility = "visible";/);
  assert.doesNotMatch(host, /element\.style\.visibility = sized/, "a paint surface must not depend on a live rect");
  assert.doesNotMatch(host, /element\.style\.visibility = painted/, "panel presence must not drive guest visibility");
});

test("an off-screen dock hides guests with opacity and blocks input", () => {
  assert.match(host, /const painted = !presented \|\| \(sized && guest\.visible\) \|\| restored;/);
  assert.match(host, /element\.style\.opacity = painted \? "1" : "0";/);
  assert.match(host, /element\.style\.pointerEvents = painted && interactive \? "auto" : "none";/);
  assert.match(host, /element\.dataset\.inputBlocked = String\(!painted \|\| !interactive\);/);
});

test("the dock keeps its last real frame instead of shrinking to zero", () => {
  assert.match(host, /if \(managed && rect && framed\) \{/);
  assert.match(host, /host\.style\.clipPath = managed \? \(dockFrame \?\? "inset\(0px 100% 100% 0px\)"\) : "none";/);
  assert.match(host, /host\.style\.opacity = managed \? \(presented \? dockOpacity : "0"\) : "1";/);
});

test("guest geometry survives a dropped hole", () => {
  assert.match(host, /if \(guest\.bounds\.width > 0 && guest\.bounds\.height > 0\) retained\.set\(guest\.id, guest\.bounds\);/);
  assert.match(host, /: retained\.get\(guest\.id\) \?\? guest\.bounds;/);
});

/**
 * Main drops the browser hole when the panel leaves, so a dock that comes back
 * reports its page as invisible until the browser view re-measures. Waiting for
 * that flag is the grey window the user reports, so the page the dock was
 * showing keeps painting for one bounded grace window.
 */
test("a returning dock keeps painting the page it came back with", () => {
  assert.match(host, /if \(presented && !dockPresented\) restoreUntil = performance\.now\(\) \+ RESTORE_GRACE_MS;/);
  assert.match(host, /const restored = placed && performance\.now\(\) < restoreUntil && paintedBefore\.has\(guest\.id\);/);
  assert.match(host, /if \(painted\) paintedBefore\.add\(guest\.id\);/);
});
