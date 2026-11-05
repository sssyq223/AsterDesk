import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const sidebarSource = await readFile(
  new URL("../src/components/Sidebar.tsx", import.meta.url),
  "utf8",
);
const globalStyles = await loadStyles();
const zhLocale = await readFile(
  new URL("../../../packages/i18n/src/locales/zh-CN/index.ts", import.meta.url),
  "utf8",
);
const enLocale = await readFile(
  new URL("../../../packages/i18n/src/locales/en/index.ts", import.meta.url),
  "utf8",
);

test("the sidebar footer is an action bar, not a fabricated identity", () => {
  // The app has no accounts; an avatar with a name implied one that never existed.
  assert.doesNotMatch(sidebarSource, /footer-profile/);
  assert.doesNotMatch(sidebarSource, /profile-menu/);
  assert.doesNotMatch(sidebarSource, /sidebar-profile-menu/);
  assert.doesNotMatch(sidebarSource, /IconUser/);
  assert.doesNotMatch(globalStyles, /\.footer-profile/);
  assert.doesNotMatch(globalStyles, /\.profile-menu/);
  for (const locale of [zhLocale, enLocale]) {
    assert.doesNotMatch(locale, /localProfile:/);
    assert.doesNotMatch(locale, /openProfileMenu:/);
  }
});

test("settings lives in the footer while search and notifications remain in the header", () => {
  const footer = sidebarSource.slice(sidebarSource.indexOf('className="sidebar-footer no-drag"'));
  assert.match(footer, /data-nav="settings"/);
  assert.doesNotMatch(footer, /data-nav="search"|<NotificationCenter/);
  assert.doesNotMatch(sidebarSource, /data-nav="plugins"|sidebar-search-action/);
  assert.equal(sidebarSource.split('data-nav="settings"').length - 1, 1);
  assert.match(sidebarSource, /aria-pressed=\{page === "settings"\}/);
});

test("footer sits on the sidebar content grid without a hairline", () => {
  const block = globalStyles.match(/\.sidebar-footer\s*\{[^}]+\}/)?.[0] ?? "";
  // The footer stacks project status above actions and stays on the 8px grid.
  assert.match(block, /padding:\s*0;/);
  assert.match(block, /margin:\s*auto 8px 8px/);
  assert.match(block, /flex-direction:\s*column/);
  assert.doesNotMatch(block, /border-top/);
  assert.match(globalStyles, /\.footer-settings\s*\{[^}]*color:\s*var\(--ds-text-primary\);[^}]*font-size:\s*var\(--text-base\);[^}]*font-weight:\s*var\(--font-weight-normal\);/s);
});

test("footer theme text keeps a compact minimum hit target", () => {
  const block = globalStyles.match(/\.footer-action\s*\{[^}]+\}/)?.[0] ?? "";
  assert.match(block, /min-width:\s*32px/);
  assert.match(block, /height:\s*32px/);
  assert.match(block, /transition:[^;]*var\(--motion-duration-fast\)/);
});

test("footer contains settings and day/night controls without a version chip", () => {
  assert.doesNotMatch(sidebarSource, /const update = useUpdateState\(\)/);
  assert.doesNotMatch(sidebarSource, /footer-build/);
  assert.match(sidebarSource, /data-nav="theme-toggle"/);
  assert.match(sidebarSource, /<span>\{t\("settings\.theme"\)\}<\/span>/);
  assert.match(sidebarSource, /<IconSettings size=\{15\}/);
  assert.match(sidebarSource, /<span>\{t\("nav\.settings"\)\}<\/span>/);
  assert.doesNotMatch(globalStyles, /\.footer-build\s*\{/);
});
