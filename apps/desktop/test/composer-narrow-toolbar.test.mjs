import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
const composerCss = readFileSync(new URL("../src/styles/composer.css", import.meta.url), "utf8");
const composer = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");

/** The narrow-toolbar block, from its threshold to the next unrelated rule. */
function narrowBlock(source) {
  const start = source.indexOf("@container composer-stack (max-width: 760px)");
  assert.notEqual(start, -1, "the narrow toolbar must query its actual composer width");
  const end = source.indexOf(".composer-toolbar .context-inspector-trigger", start);
  return end === -1 ? source.slice(start) : source.slice(start, end);
}

test("narrow composer keeps the action rail on one line when attachments add height", () => {
  const block = narrowBlock(css);
  assert.match(block, /\.composer-toolbar \{ flex-wrap: nowrap;/);
  assert.match(
    block,
    /\.composer-toolbar \.composer-left,[\s\S]*?\.composer-toolbar \.composer-right \{ flex-wrap: nowrap;/,
  );
  assert.match(block, /\.composer-toolbar \.composer-left \{ flex: 0 0 auto;/);
  assert.match(block, /\.composer-toolbar \.composer-model-thinking-chip \{[^}]*width: auto;\s*min-width: 28px;/);
  assert.match(block, /\.composer-toolbar \.composer-model-thinking-level \{[^}]*max-width: 48px;/);
  assert.match(composer, /<ComposerToolbar/);
  assert.match(composer, /<ComposerImageAttachments/);
});

/** The model-name cap must leave room for real provider-prefixed ids such as
 * `cn:deepseek-v4.1-flash`, which a 90px cap clipped at a 640px composer. */
test("the narrow model-name cap follows the composer width instead of a stub", () => {
  const block = narrowBlock(css);
  const cap = block.match(/composer-model-thinking-model \{\s*max-width:\s*min\((\d+)cqw,\s*(\d+)px\);/);
  assert.ok(cap, "the narrow model name must cap on a cqw share, not a fixed stub");
  const [, share, ceiling] = cap.map(Number);
  assert.equal(share, 46);
  assert.equal(ceiling, 190);
  for (const width of [450, 640, 760]) {
    const resolved = Math.min((width * share) / 100, ceiling);
    assert.ok(resolved >= 160, `model name only gets ${resolved}px at a ${width}px composer`);
  }
  assert.doesNotMatch(block, /max-width:\s*clamp\(44px, 15cqw, 90px\)/);
});

test("the compact tiers collapse labels without flattening action groups", () => {
  const compactStart = css.indexOf("@container composer-stack (max-width: 640px)");
  const narrowStart = css.indexOf("@container composer-stack (max-width: 400px)");
  assert.ok(compactStart >= 0 && narrowStart > compactStart);
  assert.doesNotMatch(css.slice(compactStart, narrowStart), /display:\s*contents/);
  assert.match(css, /\.composer-toolbar \.composer-right\s*\{\s*margin-left:\s*auto;/);
  assert.match(narrowBlock(css), /\.composer-toolbar \.composer-left,[\s\S]*?\.composer-toolbar \.composer-right \{ flex-wrap: nowrap; gap: 4px; \}/);
});

test("the shared layout threshold remains aligned", () => {
  const menus = css.match(/@container composer-stack \(max-width: (\d+)px\)/g) ?? [];
  assert.deepEqual(menus, [
    "@container composer-stack (max-width: 760px)",
    "@container composer-stack (max-width: 640px)",
    "@container composer-stack (max-width: 400px)",
  ]);
  assert.ok(composerCss.includes(menus[0]), "the base composer layout must use the same 760px tier");
});
