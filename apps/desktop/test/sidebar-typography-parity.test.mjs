import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const settings = await readFile(
  new URL("../src/styles/settings.css", import.meta.url),
  "utf8",
);

function rule(source, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return source.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`))?.[1] ?? "";
}

test("Settings navigation matches the sidebar type scale and keeps strong icons", () => {
  const settingsGroup = rule(settings, ".settings-nav-group-label");
  const settingsRow = rule(settings, ".settings-nav-item");
  const settingsIcon = rule(settings, ".settings-nav-icon");

  assert.match(settingsGroup, /padding:\s*0 10px 6px/);
  assert.match(settingsGroup, /line-height:\s*var\(--leading-row\)/);
  assert.match(settingsGroup, /font-weight:\s*var\(--font-weight-medium\)/);
  /*
   * Group headings deliberately part ways with the conversation rail's section
   * headers. Those collapse -- they carry a chevron and are controls, so they
   * keep row size. A settings heading is a plain label with nothing to click,
   * and matching the row's 14px and primary ink left 100 font-weight as the
   * only difference, which read as one flat list.
   */
  assert.match(settingsGroup, /font-size:\s*var\(--text-2xs\)/);
  assert.match(settingsGroup, /color:\s*var\(--ds-text-primary\)/);
  assert.match(settingsGroup, /letter-spacing:\s*var\(--tracking-wide\)/);
  // Ink stays neutral primary: the muted and secondary rungs are blue-tinted and
  // read as a different colour on the neutral rail.
  assert.doesNotMatch(settingsGroup, /--ds-text-(muted|secondary)/);
  assert.match(settingsRow, /gap:\s*var\(--ds-sidebar-icon-gap\)/);
  assert.match(settingsRow, /min-height:\s*var\(--ds-sidebar-row-height\)/);
  assert.match(settingsRow, /padding:\s*0 10px 0 var\(--ds-sidebar-row-inset\)/);
  assert.match(settingsRow, /color:\s*var\(--ds-text-primary\)/);
  assert.match(settingsRow, /font-size:\s*var\(--text-base\)/);
  assert.match(settingsRow, /line-height:\s*var\(--leading-tight\)/);
  assert.match(settingsIcon, /width:\s*var\(--ds-sidebar-icon-size\)/);
  assert.match(settingsIcon, /height:\s*var\(--ds-sidebar-icon-size\)/);
  assert.match(settingsIcon, /color:\s*var\(--ds-sidebar-icon\)/);
  assert.doesNotMatch(settingsIcon, /opacity:/);
});
