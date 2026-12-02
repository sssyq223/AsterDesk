import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = (name) => readFileSync(new URL(`../src/styles/${name}`, import.meta.url), "utf8");
const composer = css("composer.css");
const chip = readFileSync(
  new URL("../src/features/chat/composer/ComposerWorktreeChip.tsx", import.meta.url),
  "utf8",
);

/** Strip comments so they cannot ride along in front of the first selector. */
const rulesSource = composer.replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * Every declaration block whose selector list contains `selector`. The capsule
 * declarations are shared by four selectors, so a property can live in a rule
 * that a per-selector regex would never attribute to it.
 */
const bodies = (selector) => {
  const found = [];
  for (const match of rulesSource.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = match[1]
      .split(",")
      .map((part) => part.trim().replace(/\s+/g, " "));
    if (selectors.includes(selector)) found.push(match[2]);
  }
  return found;
};

const hasDeclaration = (selector, pattern) => bodies(selector).some((body) => pattern.test(body));

test("a session-history row no longer reserves a dot column", () => {
  // The mark column was 26px of empty gutter in front of every name, on rows
  // that already sit under "本会话还动过".
  assert.ok(!composer.includes(".composer-worktree-mark"), "the mark track is gone");
  assert.ok(!chip.includes("composer-worktree-mark"), "the mark span is gone");
  assert.ok(
    hasDeclaration(
      ".composer-worktree-list",
      /grid-template-columns:\s*minmax\(0, 1fr\) max-content max-content;/,
    ),
    "the list keeps three tracks: name, adds, deletes",
  );
});

test("a missing worktree still carries a visible state mark", () => {
  assert.match(chip, /entry\.present \? null : <AlertGlyph \/>/);
  assert.match(chip, /composer-worktree-row-name[\s\S]{0,120}is-broken/);
  assert.ok(
    hasDeclaration(".composer-worktree-row-name.is-broken", /color:\s*var\(--ds-error\)/),
    "a missing tree keeps a coloured name",
  );
});

test("history-row diff counts are capsules, like the current tree's", () => {
  for (const selector of [
    ".composer-worktree-row > .diff-count-add",
    ".composer-worktree-row > .diff-count-del",
  ]) {
    assert.ok(
      hasDeclaration(selector, /border-radius:\s*var\(--radius-full\)/),
      `${selector} is a capsule`,
    );
    assert.ok(hasDeclaration(selector, /padding:\s*0 6px/), `${selector} keeps the padding`);
    assert.ok(
      // Body rank, like the completed-changes card's counts. The capsule and the
      // tint are what make these read as counts; the size must not be a third,
      // smaller rank than the row they sit in.
      hasDeclaration(selector, /font-size:\s*var\(--text-base\)/),
      `${selector} keeps the body size`,
    );
  }
});

test("history and current rows tint their counts from the same tokens", () => {
  for (const [selector, token] of [
    [".composer-worktree-row > .diff-count-add", "--ds-diff-add-bg"],
    [".composer-worktree-row > .diff-count-del", "--ds-diff-del-bg"],
    [".composer-worktree-meta > .diff-count-add", "--ds-diff-add-bg"],
    [".composer-worktree-meta > .diff-count-del", "--ds-diff-del-bg"],
  ]) {
    assert.ok(
      hasDeclaration(selector, new RegExp(`background:\\s*var\\(${token}\\)`)),
      `${selector} keeps the ${token} fill`,
    );
  }
});

test("the row counts keep their own grid tracks", () => {
  assert.ok(
    hasDeclaration(".composer-worktree-row > .diff-count-add", /grid-column:\s*2;/),
    "adds sit in the second track",
  );
  assert.ok(
    hasDeclaration(".composer-worktree-row > .diff-count-del", /grid-column:\s*3;/),
    "deletes sit in the third track",
  );
});
