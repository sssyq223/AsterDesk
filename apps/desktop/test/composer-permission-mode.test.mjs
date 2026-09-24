import { readComposerSource } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const composerSource = await readComposerSource();

test("Agent and Plan permission menus present only effective selectable modes", () => {
  const permissionControlSource = composerSource.slice(
    composerSource.indexOf('className="composer-permission"'),
    composerSource.indexOf('<div className="composer-right">'),
  );

  assert.match(
    permissionControlSource,
    /\["ask", "accept-edits", "auto"\] as const/,
  );
  assert.match(
    permissionControlSource,
    /aria-checked=\{composerPermissionMode === candidate\}/,
  );
  assert.match(
    permissionControlSource,
    /t\(PERMISSION_MODE_I18N_KEYS\[candidate\]\)/,
  );
  assert.doesNotMatch(permissionControlSource, /permissionInherit/);
  assert.doesNotMatch(permissionControlSource, /\["inherit",/);
});

test("Goal keeps the permission chip visible but fixes it to Full access (auto)", () => {
  const permissionControlSource = composerSource.slice(
    composerSource.indexOf('className="composer-permission"'),
    composerSource.indexOf('<div className="composer-right">'),
  );

  assert.match(
    composerSource,
    /const composerPermissionMode: Exclude<PermissionMode, "inherit"> =\s*\n\s*mode === "goal" \? "auto" : effectivePermissionMode;/,
  );
  assert.match(permissionControlSource, /mode === "goal" \? undefined : "menu"/);
  assert.match(permissionControlSource, /disabled=\{controlsBlocked \|\| mode === "goal"\}/);
  assert.match(permissionControlSource, /permissionOpen && mode !== "goal"/);
});

test("permission tiers have descriptions and full-access styling without changing policy values", async () => {
  assert.match(composerSource, /chat.permissionMenu.fullShort/);
  assert.match(composerSource, /chat.permissionMenu.fullTitle/);
  assert.match(composerSource, /chat.permissionMenu.askDescription/);
  assert.match(composerSource, /chat.permissionMenu.editDescription/);
  assert.match(composerSource, /chat.permissionMenu.fullDescription/);
  assert.match(composerSource, /permissionMode: candidate/);
  assert.match(composerSource, /candidate === "auto" \? " is-full-access"/);
  const css = await readFile(new URL("../src/styles/composer-menus.css", import.meta.url), "utf8");
  assert.match(css, /width: min\(340px, calc\(100vw - 24px\)\)/);
  assert.match(css, /\.composer-permission-description[^}]*overflow-wrap: anywhere/);
  assert.match(css, /\.composer-permission \.mode-chip.is-full-access,[\s\S]*?color: var\(--ds-warning\)/);
  for (const locale of ["en", "zh-CN", "zh-TW", "de", "es", "fr", "ko", "tr"]) {
    const catalog = await readFile(new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url), "utf8");
    const block = catalog.match(/permissionMenu: \{([\s\S]*?)\n    \}/)?.[1];
    assert.ok(block, locale);
    for (const key of ["heading", "askTitle", "fullShort", "fullTitle", "askDescription", "editDescription", "fullDescription", "note"]) {
      assert.match(block, new RegExp(`${key}: ".+"`));
    }
  }
});
