import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";

/*
  The renderer stylesheets are only parsed for real by the production build
  (`electron-vite build` -> `@tailwindcss/vite`). Every other test reads them as
  text, so a stylesheet can be syntactically broken and still leave the whole
  suite green — which is how a duplicated selector in messages.css left an
  unclosed block that failed the build with
  "Missing closing } at .context-inspector-ring".
*/
const stylesDir = new URL("../src/styles/", import.meta.url);
const files = readdirSync(stylesDir).filter((name) => name.endsWith(".css")).sort();

/*
  Blank comments and string literals so their braces cannot be counted. The
  replacement keeps the length *and* the line breaks of what it removes, so a
  line number reported from the stripped text still points at the real line in
  the file — deleting the text instead shifted every later line by however many
  lines the comment occupied. Comments are blanked first, so an apostrophe in
  prose ("doesn't") cannot open a bogus string literal.
*/
function strip(css) {
  const blank = (match) => match.replace(/[^\n]/g, " ");
  return css
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/"(?:[^"\\]|\\.)*"/g, blank)
    .replace(/'(?:[^'\\]|\\.)*'/g, blank);
}

test("every renderer stylesheet is brace-balanced so the production build can parse it", () => {
  assert.ok(files.length > 20, `expected the stylesheet set, found ${files.length} files`);
  for (const file of files) {
    const css = strip(readFileSync(new URL(file, stylesDir), "utf8"));
    let depth = 0;
    let opened = null;
    const lines = css.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      for (const character of line) {
        if (character === "{") {
          depth += 1;
          if (depth === 1) opened = index + 1;
        } else if (character === "}") {
          depth -= 1;
          assert.ok(depth >= 0, `${file}:${index + 1} closes a block that was never opened`);
        }
      }
    }
    assert.equal(depth, 0, `${file}: a block opened on line ${opened} is never closed`);
  }
});

test("no stylesheet opens the same selector twice in a row", () => {
  for (const file of files) {
    const lines = strip(readFileSync(new URL(file, stylesDir), "utf8")).split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const selector = line.trim();
      if (!selector.endsWith("{")) continue;
      // A repeated selector line is the shape the duplicated rule took; the
      // first copy then swallowed the second block's braces.
      assert.notEqual(
        selector,
        (lines[index - 1] ?? "").trim(),
        `${file}:${index + 1} repeats the selector "${selector}" on consecutive lines`,
      );
    }
  }
});

/*
  Braces can balance while the tree they describe is wrong. The transcript
  changes card was styled as `.message-error .transcript-completed-changes *`
  because its rule sat inside a `.message-error {` whose body had been lost:
  the outer block then simply contained the card as a nested rule, every brace
  still matched, and nothing else in the suite noticed.

  These stylesheets never nest a selector rule inside another selector rule —
  indented selectors only ever appear inside an at-rule (`@media`, `@container`,
  `@keyframes`, ...) or as a continuation of a selector list. So "a selector
  frame directly inside a selector frame" is always a lost-body symptom.
*/
function selectorRulesNestedInRules(css) {
  const offenders = [];
  const stack = [];
  let prelude = "";
  let line = 1;
  for (const character of css) {
    if (character === "\n") {
      line += 1;
      prelude += character;
      continue;
    }
    if (character === "{") {
      const text = prelude.trim();
      const isAtRule = text.startsWith("@");
      if (!isAtRule) {
        const parent = stack[stack.length - 1];
        if (parent && parent.kind === "selector") {
          offenders.push({ line, text, parent });
        }
      }
      stack.push({ kind: isAtRule ? "at" : "selector", text, line });
      prelude = "";
      continue;
    }
    if (character === "}") {
      stack.pop();
      prelude = "";
      continue;
    }
    prelude += character;
  }
  return offenders;
}

test("no stylesheet nests a selector rule inside another selector rule", () => {
  for (const file of files) {
    const css = strip(readFileSync(new URL(file, stylesDir), "utf8"));
    const offenders = selectorRulesNestedInRules(css);
    const first = offenders[0];
    assert.equal(
      offenders.length,
      0,
      first
        ? `${file}:${first.line} opens "${first.text}" inside "${first.parent.text}" ` +
          `(opened line ${first.parent.line}). If that outer body was not lost, ` +
          `use an at-rule or a top-level selector instead.`
        : "",
    );
  }
});

/*
  The other half of a lost body: the declarations disappear and an empty rule is
  left behind. That parses cleanly and matches nothing, so nothing complains. An
  intentionally empty body is legitimate, but it has to say so — see
  `.app-shell.is-booting` in base.css, which exists to keep the shell painted.
*/
test("no stylesheet has a rule body that is empty without a comment saying why", () => {
  for (const file of files) {
    const raw = readFileSync(new URL(file, stylesDir), "utf8");
    const css = strip(raw);
    const stack = [];
    let line = 1;
    let offender = null;
    for (let index = 0; index < css.length; index += 1) {
      const character = css[index];
      if (character === "\n") {
        line += 1;
        continue;
      }
      if (character === "{") {
        stack.push({ at: index, line });
        continue;
      }
      if (character !== "}") continue;
      const open = stack.pop();
      assert.ok(open, `${file}:${line} closes a block that was never opened`);
      if (css.slice(open.at + 1, index).trim() !== "") continue;
      // Comments became blanks in `strip`, so look for one in the raw text.
      // `strip` keeps offsets aligned, so the same range is valid there.
      const hadComment = /\/\*[\s\S]*?\*\//.test(raw.slice(open.at + 1, index));
      if (!hadComment && offender === null) offender = open.line;
    }
    assert.equal(
      offender,
      null,
      offender === null
        ? ""
        : `${file}:${offender} has an empty rule body with no comment explaining it. ` +
          `Did the block lose its declarations?`,
    );
  }
});
