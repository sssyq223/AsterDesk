import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

/**
 * Shell tonal ladder (D604).
 *
 * The three columns are one rule — a seed supplies the hue, each column keeps a
 * fixed OKLCH lightness — instead of three hand-picked hex values. These
 * assertions exist because the two failure modes are invisible in review:
 *
 *  - replacing the fixed L with a `color-mix` flattens the ladder (mixing moves
 *    L, so tinting also rescales the steps);
 *  - raising `--ds-shell-chroma` off 0 tints the built-in shell, so a neutral
 *    install no longer matches the shipped pixels.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const tokens = read("../src/styles/tokens.css");

const DARK_SELECTOR = ':root,\n:root[data-theme="dark"] {';
const LIGHT_SELECTOR = ':root[data-theme="light"] {';

/** Declarations of one theme block, keyed by property, comments stripped. */
function themeBlock(source, selector) {
  const start = source.indexOf(selector);
  assert.notEqual(start, -1, `missing ${selector}`);
  const rest = source.slice(start + selector.length);
  // The block ends at the first `}` that closes the rule; the token blocks are
  // flat (no nested rules), so brace counting from the opening is enough.
  let depth = 0;
  let end = 0;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "{") depth += 1;
    else if (rest[i] === "}") {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    }
  }
  const body = rest.slice(0, end).replace(/\/\*[\s\S]*?\*\//g, "");
  const declarations = new Map();
  for (const match of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    declarations.set(match[1], match[2].replace(/\s+/g, " ").trim());
  }
  return declarations;
}

const dark = themeBlock(tokens, DARK_SELECTOR);
const light = themeBlock(tokens, LIGHT_SELECTOR);

/** The three columns, and the L token each one reads, per theme. */
const LADDER = [
  {
    theme: "dark",
    block: dark,
    columns: [
      { token: "--ds-bg-under", l: "--ds-shell-l-rail", anchor: "0" },
      { token: "--ds-bg-primary", l: "--ds-shell-l-conv", anchor: "0.209" },
      { token: "--ds-bg-dock", l: "--ds-shell-l-dock", anchor: "0.2478" },
    ],
  },
  {
    theme: "light",
    block: light,
    columns: [
      { token: "--ds-settings-rail-bg", l: "--ds-shell-l-rail-light", anchor: "0.9762" },
      { token: "--ds-bg-primary", l: "--ds-shell-l-conv-light", anchor: "1" },
      { token: "--ds-bg-dock", l: "--ds-shell-l-dock-light", anchor: "0.9886" },
    ],
  },
];

test("every column reads the seed hue at a fixed lightness", () => {
  for (const { theme, block, columns } of LADDER) {
    for (const { token, l } of columns) {
      const value = block.get(token);
      assert.ok(value, `${theme}: missing ${token}`);
      // Exactly `oklch(from var(--ds-shell-seed) <L> <chroma> h)`: the hue is
      // inherited from the seed, and lightness comes from the ladder token
      // rather than from the seed colour. Lifting either into the seed would
      // make a hue change move the steps too.
      assert.match(
        value,
        /^oklch\(\s*from var\(--ds-shell-seed\) .* h\s*\)$/,
        `${theme}: ${token} must derive from the shell seed, got "${value}"`,
      );
      assert.match(
        value,
        new RegExp(`var\\(${l.replace(/[-]/g, "\\-")}\\)`),
        `${theme}: ${token} must take its lightness from ${l}`,
      );
      // A single `h` channel with no offsets is what makes the hue inert at
      // zero chroma, which is the property the neutral default relies on.
      assert.match(value, / h\s*\)$/, `${theme}: ${token} must inherit the hue unmodified`);
    }
  }
});

test("the neutral default collapses to the shipped greys", () => {
  // `--ds-shell-chroma: 0` is the whole reason the built-in shell is unchanged:
  // zero chroma makes the hue channel inert, so each rung resolves to the grey
  // it shipped with rather than a tinted approximation.
  assert.equal(dark.get("--ds-shell-chroma"), "0", "dark chroma default must be 0");
  const lightChroma = light.get("--ds-shell-chroma") ?? dark.get("--ds-shell-chroma");
  assert.equal(lightChroma, "0", "light chroma default must be 0");
  assert.ok(dark.get("--ds-shell-seed"), "the seed must be defined on the root block");

  // The ladder anchors are the exact OKLCH lightness of those greys. If one of
  // these changes, the neutral shell repaints and the shipped-pixel assertions
  // in work-panel-surface-parity stop agreeing with the tokens.
  for (const { theme, block, columns } of LADDER) {
    for (const { l, anchor } of columns) {
      const value = block.get(l);
      assert.ok(value, `${theme}: missing ${l}`);
      // The rail is the one rung whose lightness is a formula: it sits at 0 in
      // the neutral shell and lifts with chroma so a seeded hue survives.
      if (theme === "dark" && l === "--ds-shell-l-rail") {
        assert.match(
          value,
          /^min\(calc\(var\(--ds-shell-chroma\) \* [\d.]+\)/,
          `${theme}: the rail floor must track chroma, got "${value}"`,
        );
        continue;
      }
      assert.equal(Number(value), Number(anchor), `${theme}: ${l} must stay ${anchor}`);
    }
  }
});

test("a chroma change cannot invert the ladder", () => {
  // The rail is capped below the conversation rung, the dock above it. Reading
  // the cap out of the token rather than trusting the comment: a cap at or above
  // the conversation L would put the sidebar brighter than the pane it borders,
  // which is the polarity regression 65b09a358 shipped and this change reverts.
  const rail = dark.get("--ds-shell-l-rail");
  const cap = Number(rail.match(/,\s*([\d.]+)\s*\)/)?.at(1));
  assert.ok(Number.isFinite(cap), `cannot read the rail cap from "${rail}"`);
  const conv = Number(dark.get("--ds-shell-l-conv"));
  const dock = Number(dark.get("--ds-shell-l-dock"));
  assert.ok(cap < conv, `rail cap ${cap} must stay below the conversation rung ${conv}`);
  assert.ok(conv < dock, "the conversation rung must stay darker than the dock rung");

  // Same ordering on the light side, where the rail is the lowest rung.
  const lightRail = Number(light.get("--ds-shell-l-rail-light"));
  const lightConv = Number(light.get("--ds-shell-l-conv-light"));
  const lightDock = Number(light.get("--ds-shell-l-dock-light"));
  assert.ok(lightRail < lightDock, "light rail must stay the deepest column");
  assert.ok(lightDock < lightConv, "light dock must stay below the conversation pane");
});

test("no column is expressed as a colour mix", () => {
  // `color-mix` moves lightness as well as hue, so tinting with it rescales the
  // steps: a 10% green mix over the #000000 rail jumps rail-to-pane contrast
  // from 1.183 to 1.319 instead of keeping the ladder. Relative OKLCH syntax is
  // the only form that holds L while taking the seed's hue.
  for (const { theme, block, columns } of LADDER) {
    for (const { token } of columns) {
      const value = block.get(token);
      assert.doesNotMatch(value, /color-mix\(/, `${theme}: ${token} must not use color-mix`);
    }
  }
});

/** Surfaces inside a column that must ride the same seed as the columns. */
const INNER_SURFACES = [
  "--ds-bg-secondary", "--ds-bg-tertiary", "--ds-bg-inset", "--ds-bg-under",
  "--ds-bg-elevated", "--ds-bg-hover", "--ds-bg-active", "--ds-bg-composer",
  "--ds-bg-chip", "--ds-tile", "--ds-tile-hover", "--ds-tile-deep", "--ds-raised",
];

test("secondary surfaces inside a column ride the same seed", () => {
  // A seeded shell that keeps neutral grey hover rows is the failure this
  // guards: on a pink plate the selected row, the hover fill and the tile all
  // stayed grey, so the tint looked painted on top of a different product.
  // Each surface keeps its own L token, reverse-solved from the grey it shipped
  // with, so chroma 0 still resolves to that exact byte.
  for (const token of INNER_SURFACES) {
    const value = light.get(token);
    assert.ok(value, `light: missing ${token}`);
    assert.match(
      value,
      /^oklch\(\s*from var\(--ds-shell-seed\) .* h\s*\)$/,
      `light: ${token} must derive from the shell seed, got "${value}"`,
    );
    assert.doesNotMatch(value, /color-mix\(/, `${token} must not use color-mix`);
  }

  // Elevated panels may reuse another token as long as it is itself seeded.
  for (const token of ["--ds-bg-elevated-opaque", "--ds-settings-field-bg"]) {
    const value = light.get(token);
    assert.ok(value, `light: missing ${token}`);
    assert.match(
      value,
      /^var\(--ds-(bg-elevated|shell-seed)\)/,
      `light: ${token} must resolve to a seeded surface, got "${value}"`,
    );
  }

  // The inner ramp keeps its depth order: a hover fill must never be lighter
  // than the tile it sits on, or the row reads as raised. On the near-white
  // rail the interaction washes sink instead of lifting: a hovered row clears
  // the rail downward and a selected row sits one step below the hover, so the
  // selection stays the more prominent of the two. The old lift above the rail
  // only worked while the rail itself was #ebebeb.
  const l = (name) => Number(light.get(name));
  assert.ok(l("--ds-shell-l-inset-light") < l("--ds-shell-l-quiet-light"));
  assert.ok(
    l("--ds-shell-l-active-light") < l("--ds-shell-l-quiet-light"),
    "a selected row must sink below the hovered row",
  );
  assert.ok(
    l("--ds-shell-l-quiet-light") < l("--ds-shell-l-rail-light"),
    "the row hover fill must stay below the rail it sits on",
  );
  assert.ok(l("--ds-shell-l-rail-light") < l("--ds-shell-l-tile-light"));
  assert.ok(l("--ds-shell-l-quiet-light") < l("--ds-shell-l-under-light"));
  assert.ok(l("--ds-shell-l-under-light") < l("--ds-shell-l-surface-light"));
  assert.ok(l("--ds-shell-l-surface-light") < l("--ds-shell-l-rail-light"));
  assert.ok(l("--ds-shell-l-surface-light") < l("--ds-shell-l-tile-light"));
  assert.ok(l("--ds-shell-l-tile-light") < l("--ds-shell-l-conv-light"));
});

test("the light default bubble and rail share one near-white paper tone", () => {
  // The user bubble default and the sidebar rail are the two neutral surfaces a
  // light session shows at once, so they must resolve to the same shipped grey
  // instead of drifting apart when the rail moves. Dark keeps black on purpose.
  assert.equal(light.get("--ds-bg-sidebar"), "var(--ds-settings-rail-bg, #f7f7f7)");
  assert.equal(light.get("--ds-sidebar-glass-tint"), "#f7f7f7");
  assert.equal(light.get("--ds-user-message-bg"), "#f7f7f7");
  assert.equal(dark.get("--ds-user-message-bg"), "#000000");
});

test("sidebar selection is painted by tone, never by a drawn ring", () => {
  // The light theme used to add `box-shadow: inset 0 0 0 1px var(--ds-border-strong)`
  // on the active row and `--ds-border-subtle` on hover. That ring is what went
  // grey once the shell took a hue, and it made a selected row look like an
  // input field. It also only existed on session rows, so the assistant entry
  // had no selection affordance at all.
  const sidebar = read("../../../packages/chat-ui/src/sidebar.css");
  const light = sidebar.slice(sidebar.indexOf(':root[data-theme="light"]'));
  assert.doesNotMatch(
    light,
    /box-shadow:\s*inset\s+0\s+0\s+0\s+1px/,
    "the light theme must not draw a 1px ring around sidebar rows",
  );

  // A selected session row says so with tone. The assistant entry is absent
  // from this rule on purpose: it opens one fixed conversation, so a standing
  // highlight claimed a state the chat column was often not in.
  assert.match(
    sidebar,
    /\.thread-item\.active\b[\s\S]{0,120}?background:\s*var\(--ds-bg-active\)/,
    "session selection is painted with the active tone",
  );
  assert.doesNotMatch(
    sidebar,
    /\.sidebar-primary-action\[aria-current/,
    "the assistant entry carries no standing selection style",
  );
});
