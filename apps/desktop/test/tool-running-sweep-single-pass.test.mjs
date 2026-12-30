import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

const stylesheet = await read("../../../packages/chat-ui/src/readability.css");

// A running tool row prints two spans side by side: the action label
// ("正在运行命令") and the command text. `background-size` percentages resolve
// against the painted element's own box, so when each span carried its own
// gradient the narrow label finished its pass while the long command was still
// sweeping. That read as two separate sweeps instead of one. The fix is to
// paint the gradient once on the row header that contains both spans.
const ruleBody = (selectorPattern) => {
  const match = stylesheet.match(selectorPattern);
  assert.ok(match, `expected a rule matching ${selectorPattern}`);
  return match[1];
};

test("the running row paints one gradient on the header that holds both spans", () => {
  const header = ruleBody(
    /\.thread-content \.tool-row\.is-tool-running:not\(\.open\):not\(\.subagent-topology-node\) > \.tool-row-head > \.tool-row-header \{([^}]*)\}/,
  );
  assert.match(header, /background-image:\s*linear-gradient/);
  assert.match(header, /background-size:\s*260% 100%/);
  assert.match(header, /background-clip:\s*text/);
  assert.match(header, /animation:\s*tool-running-text-sweep/);
});

test("dark wallpaper uses completed ink for ordinary running sweeps only", async () => {
  const desktop = await read("../src/styles/chat-readability.css");
  const rule = desktop.match(/:root:not\(\[data-theme="light"\]\) \.app-shell:has\(\.app-scenic-backdrop\[data-active="true"\]\)\s+\.thread-content :is\(([^{}]+)\)\s*\{([^}]*)\}/);
  assert.ok(rule, "dark wallpaper needs a scoped sweep ink override");
  assert.deepEqual(rule[1].split(",").map((selector) => selector.trim()).sort(), [
    ".tool-activity-group.is-tool-running:not(.open):not(.has-subagents) > .tool-activity-header > .tool-activity-label",
    ".tool-row.is-tool-running:not(.open):not(.subagent-topology-node) > .tool-row-head > .tool-row-header",
  ]);
  assert.match(rule[2], /--chat-tool-ink:\s*var\(--chat-tool-meta-ink\);/);
});

test("the two text spans no longer carry their own sweep geometry", () => {
  // Only the transparent ink may remain on the spans; a gradient or animation
  // there would restart the sweep in a second coordinate space.
  const spans = ruleBody(
    /\.tool-row-header > :is\(\.tool-row-name, \.tool-row-summary\) \{([^}]*)\}/,
  );
  assert.match(spans, /color:\s*transparent/);
  assert.doesNotMatch(spans, /background-image/);
  assert.doesNotMatch(spans, /background-size/);
  assert.doesNotMatch(spans, /animation:/);
});

test("the collapsed group label still sweeps its own single-element sentence", () => {
  // The collapsed group joins the action and the live detail into one span, so
  // it needs no shared parent and must keep working unchanged.
  const group = ruleBody(
    /\.tool-activity-group\.is-tool-running:not\(\.open\) > \.tool-activity-header > \.tool-activity-label:not\(\.write-progress-label\),\n\s*\.thread-content \.tool-row[\s\S]*?\{([^}]*)\}/,
  );
  assert.match(group, /background-image:\s*linear-gradient/);
  assert.match(group, /animation:\s*tool-running-text-sweep/);
});

test("a folded group still halts the nested row sweep", () => {
  const paused = ruleBody(
    /\[aria-hidden="true"\] \.tool-row\.is-tool-running[\s\S]*?\.tool-row-header \{([^}]*)\}/,
  );
  assert.match(paused, /animation-play-state:\s*paused/);
});

test("reduced motion and forced colors keep ordinary ink", () => {
  // Every sweep declaration stays inside the same guard, so a user who opts out
  // of motion never sees transparent text.
  const guards = stylesheet.indexOf(
    "@media (prefers-reduced-motion: no-preference) and (forced-colors: none)",
  );
  assert.notEqual(guards, -1);
  const transparentInk = stylesheet.indexOf("color: transparent", guards);
  const sweepAnimation = stylesheet.indexOf("animation: tool-running-text-sweep", guards);
  assert.ok(transparentInk > guards, "transparent ink stays inside the motion guard");
  assert.ok(sweepAnimation > guards, "the sweep stays inside the motion guard");
  assert.ok(stylesheet.indexOf("@supports (background-clip: text)") > 0);
});
