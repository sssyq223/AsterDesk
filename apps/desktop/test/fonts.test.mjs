import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFontOptions,
  cssFamilyForName,
  readableFontFamily,
} from "../src/lib/fonts.ts";

const CJK_FALLBACK = `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`;

test("cssFamilyForName quotes names and escapes single quotes", () => {
  assert.equal(cssFamilyForName("PingFang SC"), "'PingFang SC'");
  assert.equal(cssFamilyForName("O'Brien"), "'O\\'Brien'");
});

test("readableFontFamily extracts the first family without quotes", () => {
  assert.equal(readableFontFamily(`"Geist", "Noto Sans SC", sans-serif`), "Geist");
  assert.equal(readableFontFamily("'Fira Code', monospace"), "Fira Code");
  assert.equal(readableFontFamily("Arial"), "Arial");
});

test("buildFontOptions orders the default before system fonts", () => {
  const options = buildFontOptions(["PingFang SC", "Arial"], undefined);
  assert.equal(options[0].value, "");
  assert.equal(options[0].group, "default");
  assert.deepEqual(
    options.map((option) => option.group),
    ["default", "system", "system"],
  );
  const system = options.filter((option) => option.group === "system");
  assert.deepEqual(system.map((option) => option.label), ["PingFang SC", "Arial"]);
});

test("the app offers no bundled family", () => {
  const options = buildFontOptions(["Arial"], undefined);
  assert.ok(options.every((option) => option.group !== "bundled"));
});

test("every offered stack ends in the system CJK fallback tier", () => {
  const options = buildFontOptions(["Arial"], undefined);
  for (const option of options.slice(1)) {
    assert.ok(
      option.value.endsWith(CJK_FALLBACK),
      `${option.label} does not end in the CJK fallback tier`,
    );
  }
});

test("buildFontOptions keeps a stored selection that is no longer known", () => {
  const stored = `"Removed Font", "Noto Sans SC", sans-serif`;
  const options = buildFontOptions([], stored);
  assert.equal(options[0].value, stored);
  assert.equal(options[0].group, "custom");
  assert.equal(options[0].label, "Removed Font");
});

test("buildFontOptions keeps a stack naming a formerly bundled family", () => {
  const stored = `"Geist", ${CJK_FALLBACK}`;
  const options = buildFontOptions(["PingFang SC"], stored);
  assert.equal(options[0].value, stored);
  assert.equal(options[0].group, "custom");
  assert.equal(options[0].label, "Geist");
});

test("buildFontOptions treats an empty stored stack as the system default", () => {
  const options = buildFontOptions(["PingFang SC"], "");
  assert.equal(options[0].value, "");
  assert.equal(options[0].group, "default");
  assert.ok(options.every((option) => option.group !== "custom"));
});


test('composer uses Latin-first default metrics without overriding explicit font choices', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = file => readFile(new URL(file, import.meta.url), 'utf8');
  const css = await read('../src/styles/composer.css');
  const tokens = await read('../src/styles/tokens.css');
  const shell = await read('../src/features/app/useAppShellRuntime.tsx');
  // Match exact members of selector lists, not a prefix or an unrelated rule.
  const rules = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  for (const selector of [".composer-input", ".composer-textarea"]) {
    const fontRules = rules.filter(([, selectors, body]) =>
      selectors.split(",").some(value => value.trim() === selector) && /font-family\s*:/.test(body));
    assert.ok(fontRules.length, `${selector} must declare its composer font`);
    assert.match(fontRules.at(-1)[2], /font-family:\s*var\(--font-composer\)\s*;/);
  }
  assert.match(tokens, /--font-composer: -apple-system, BlinkMacSystemFont, "Segoe UI", var\(--font-sans\)/);
  assert.match(shell, /setProperty\("--font-composer", settings.fontFamily\)/);
  assert.match(shell, /removeProperty\("--font-composer"\)/);
});
