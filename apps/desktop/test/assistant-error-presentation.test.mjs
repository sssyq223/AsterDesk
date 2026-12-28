import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import i18next from "i18next";
import * as shared from "@asterdesk/shared";

function load(url, dependencies = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("require", "exports", code)((name) => dependencies[name] ?? {}, exports);
  return exports;
}

const recovery = load(new URL("../src/lib/assistant-error-recovery.ts", import.meta.url), { "@asterdesk/shared": shared });

for (const locale of ["en", "zh-CN"]) {
  const catalog = load(new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url)).default;
  const i18n = i18next.createInstance();
  await i18n.init({ lng: locale, resources: { [locale]: { translation: catalog } } });
  const { AssistantErrorMessage } = load(new URL("../src/features/chat/transcript/shared.tsx", import.meta.url), {
    react: React,
    "react/jsx-runtime": jsx,
    "react-i18next": { useTranslation: () => ({ t: i18n.t }) },
    "@asterdesk/shared": shared,
    "../../../lib/assistant-error-recovery": recovery,
    "../../../stores/app-store": { useAppStore: (selector) => selector({ retryAssistantMessage: () => {} }) },
    "../../../lib/disclosure-anchor-context": { useDisclosureAnchorNotifier: () => undefined },
    "../../../components/Markdown": { useCopy: () => ({ copied: false, copy: () => {} }) },
    "../../../components/icons": new Proxy({}, { get: () => () => React.createElement("svg") }),
    "../../../components/ui": { TooltipButton: ({ children }) => React.createElement("button", {}, children) },
  });
  for (const [code, kind, settings, retriable] of [
    ["INTERNAL", "application", false, false],
    ["AGENT_UNAVAILABLE", "application", false, true],
    ["UNKNOWN_ERROR", "unknown", false, false],
    ["CONTEXT_COMPACTION_FAILED", "application", false, false],
    ["PROVIDER_QUOTA_EXHAUSTED", "billing", true, false],
    ["PROVIDER_ENDPOINT_NOT_FOUND", "configuration", true, false],
    ["NETWORK_CONFIGURATION_ERROR", "configuration", true, false],
    ["MUTATION_RETRY_BUDGET_EXHAUSTED", "tool", false, true],
    ["NETWORK_ERROR", "network", false, true],
  ]) {
    test(`${locale}: ${code} renders its category, summary and recovery actions`, () => {
      const html = renderToStaticMarkup(React.createElement(AssistantErrorMessage, { message: {
        id: "fixture", role: "assistant", content: "", createdAt: "2026-11-20T00:00:00Z",
        error: { code, message: "network quota model upstream aborted", retriable },
      } }));
      assert.ok(html.includes(`kind-${kind}`));
      assert.ok(html.includes(catalog.chat.errorKind[kind]));
      assert.ok(html.includes(renderToStaticMarkup(React.createElement("strong", {}, catalog.errors[code]))));
      assert.equal(html.includes(catalog.errors.action.openSettings), settings);
      // A failed turn is continued by the user's own next message; the card no
      // longer offers a replay that truncated the transcript.
      assert.equal(html.includes(`>${catalog.errors.action.retry}</button>`), false);
    });
  }
}
