import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import ts from "typescript";
import { catalogs } from "../../../packages/i18n/src/index.ts";

const source = readFileSync(new URL("../src/features/chat/composer/NativeSessionNotice.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const loaded = { exports: {} };
new Function("require", "module", "exports", code)(createRequire(import.meta.url), loaded, loaded.exports);
const { NativeSessionNotice } = loaded.exports;

const reasons = {
  "legacy-format": "legacyFormat", busy: "busy", "changed-externally": "changedExternally",
  "invalid-session": "invalidSession", "missing-cwd": "missingCwd",
  "missing-trailing-newline": "missingTrailingNewline", "provider-unavailable": "providerUnavailable",
  "project-untrusted": "projectUntrusted",
};

for (const [locale, catalog] of Object.entries(catalogs)) {
  test(`${locale}: native read-only status explains every reason without exposing protocol tokens`, async () => {
    const i18n = createInstance();
    await i18n.init({ lng: locale, resources: { [locale]: { translation: catalog } }, interpolation: { escapeValue: false } });
    for (const [reason, key] of Object.entries(reasons)) {
      const html = renderToStaticMarkup(React.createElement(NativeSessionNotice, { reason, t: i18n.t.bind(i18n) }));
      assert.match(html, /role="status"/);
      assert.ok(html.includes(catalog.chat.nativeReadOnly[key].replaceAll("'", "&#x27;")));
      if (reason.includes("-")) assert.ok(!html.includes(reason));
    }
    for (const reason of [undefined, "unknown-reason-<script>"]) {
      const html = renderToStaticMarkup(React.createElement(NativeSessionNotice, { reason, t: i18n.t.bind(i18n) }));
      assert.ok(html.includes(catalog.chat.nativeReadOnly.unavailable));
      assert.ok(!html.includes("unknown-reason"));
    }
  });
}
