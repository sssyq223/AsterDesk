import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

/**
 * Every custom property a stylesheet reads must resolve.
 *
 * A `var(--x)` whose name no stylesheet defines and no script injects does not
 * fall back to a sensible default: the whole declaration is dropped at
 * computed-value time. That failure is silent — the rule still reads correctly
 * in review, and the element simply paints nothing. It is how `.work-panel-body`
 * spent a release painting no background because of `--ds-bg-app`, and it is why
 * the same class of bug is asserted here for every partial at once instead of
 * one surface at a time.
 */

const styleDirs = [
  new URL("../src/styles/", import.meta.url),
  new URL("../../../packages/chat-ui/src/", import.meta.url),
];

/**
 * Names assigned at runtime, so no stylesheet may declare them. Each entry
 * records who owns the value; `stale` below fails if one is no longer used, so
 * this list cannot quietly rot into a blanket exemption.
 */
const RUNTIME = new Map([
  ["--appearance-user-bg", "appearance color overrides (packages/shared/src/appearance-colors.ts)"],
  ["--appearance-user-fg", "appearance color overrides (packages/shared/src/appearance-colors.ts)"],
  ["--appearance-send-bg", "appearance color overrides (packages/shared/src/appearance-colors.ts)"],
  ["--appearance-send-fg", "appearance color overrides (packages/shared/src/appearance-colors.ts)"],
  ["--ds-text-link", "accent link color (packages/shared/src/appearance-colors.ts)"],
  ["--ds-shell-seed", "shell tint seed (packages/shared/src/appearance-colors.ts)"],
  ["--ds-shell-chroma", "shell tint strength (packages/shared/src/appearance-colors.ts)"],
  ["--work-panel-width", "work-panel resize state (main-pane store)"],
  ["--sidebar-transfer-main-width", "sidebar transfer drag state"],
  ["--minimap-marker-count", "transcript minimap marker count"],
  ["--thread-title-shift", "sidebar thread title marquee offset"],
  ["--thread-title-scroll-duration", "sidebar thread title marquee duration"],
  ["--composer-dock-height", "composer dock measurement"],
  ["--submitted-turn-runway", "submitted turn measurement"],
  ["--main-pane-right-space", "main pane measurement"],
  ["--ds-main-pane-min-width", "main pane measurement"],
  ["--ds-preview-action-lane-width", "work panel preview lane measurement"],
  ["--ds-window-controls-edge-inset", "window control placement"],
  ["--git-graph-width", "project git graph measurement"],
  ["--magnify", "hover magnify state"],
  ["--stagger", "settings list stagger index"],
  ["--spark-cycle", "thinking slider animation phase"],
  ["--spark-scale", "thinking slider animation scale"],
  [
    "--wallpaper-dominant-color",
    "wallpaper engine derived palette",
  ],
  [
    "--wallpaper-letterbox-color",
    "wallpaper engine derived palette",
  ],
  [
    "--text",
    "legacy chat-ui alias, only ever read as a var() fallback",
  ],
  [
    "--muted",
    "legacy chat-ui alias, only ever read as a var() fallback",
  ],
  [
    "--surface",
    "legacy chat-ui alias, only ever read as a var() fallback",
  ],
  [
    "--surface-raised",
    "legacy chat-ui alias, only ever read as a var() fallback",
  ],
]);

const stylesheets = [];
for (const dir of styleDirs) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".css")) continue;
    const path = new URL(entry.name, dir);
    stylesheets.push({ name: entry.name, source: readFileSync(path, "utf8") });
  }
}

assert.ok(stylesheets.length > 20, `expected the style split, found ${stylesheets.length} files`);

const declared = new Set();
for (const { source } of stylesheets) {
  for (const match of source.matchAll(/(--[a-z0-9-]+)\s*:/gi)) declared.add(match[1]);
}

/** `var(--name)` where the declaration would be dropped outright. */
const unresolved = [];
for (const { name, source } of stylesheets) {
  source.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)) {
      const property = match[1];
      if (declared.has(property) || RUNTIME.has(property)) continue;
      unresolved.push(`${name}:${index + 1} reads ${property}`);
    }
  });
}

test("no stylesheet reads a custom property that would drop its declaration", () => {
  assert.deepEqual(unresolved, [], "unresolved custom properties:\n" + unresolved.join("\n"));
});

test("the runtime allowlist has no entries the stylesheets stopped reading", () => {
  const used = new Set();
  for (const { source } of stylesheets) {
    for (const match of source.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) used.add(match[1]);
  }
  const stale = [...RUNTIME.keys()].filter((name) => !used.has(name));
  assert.deepEqual(stale, [], "allowlist entries no stylesheet reads any more: " + stale.join(", "));
});