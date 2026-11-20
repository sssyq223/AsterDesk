import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import * as React from "react";
import * as jsx from "react/jsx-runtime";
import * as shared from "@asterdesk/shared";

function load(path, dependencies) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("require", "exports", code)(name => dependencies[name] ?? {}, exports);
  return exports;
}
const recovery = load("../src/lib/assistant-error-recovery.ts", { "@asterdesk/shared": shared });
function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}
function fixture(surface, code, retriable, isRunning) {
  const calls = [];
  const state = {
    activeSessionId: "fixture", retainedSessionIds: ["fixture"], sessions: [],
    messages: [{ role: "user", content: "Task" }], pendingPermissions: [], pendingAsks: [],
    error: "Failure", errorCode: code, errorRetriable: retriable, isRunning,
    retryAssistantMessage: id => calls.push(["retryMessage", id]),
    retryLastPrompt: () => calls.push(["retryLast"]),
    setSettingsTab: tab => calls.push(["tab", tab]),
    setPage: page => calls.push(["page", page]),
  };
  const useAppStore = Object.assign(selector => selector(state), { getState: () => state });
  const dependencies = {
    react: { ...React, memo: component => component, useMemo: fn => fn(),
      useState: initial => [initial, () => {}], useRef: current => ({ current }), useId: () => "details" },
    "react/jsx-runtime": jsx,
    "react-i18next": { useTranslation: () => ({ t: key => key }) },
    "@asterdesk/shared": shared,
    "../../../stores/app-store": { useAppStore }, "../stores/app-store": { useAppStore },
    "../../../lib/assistant-error-recovery": recovery, "../lib/assistant-error-recovery": recovery,
    "../../../lib/disclosure-anchor-context": { useDisclosureAnchorNotifier: () => undefined },
    "../lib/assistant-presentation": { useAssistantPresentation: () => false },
    "../lib/pending-permissions": { headPermission: () => undefined },
    "../lib/pending-asks": { headAsk: () => undefined },
    "../../../components/icons": new Proxy({}, { get: () => () => null }),
  };
  const tree = surface === "card"
    ? load("../src/features/chat/transcript/shared.tsx", dependencies).AssistantErrorMessage({
      message: { id: "failed-message", error: { code, message: "Failure", retriable } },
    })
    : load("../src/components/ChatSurface.tsx", dependencies).ChatSurface();
  return { calls, buttons: nodes(tree).filter(node => node.type === "button") };
}

for (const surface of ["card", "notice"]) {
  for (const [code, tab] of [
    ["NETWORK_CONFIGURATION_ERROR", "general"],
    ["MODEL_NOT_CONFIGURED", "agent"], ["PROVIDER_SECRET_MISSING", "agent"],
    ["PROVIDER_UNAUTHORIZED", "agent"], ["PROVIDER_REQUEST_INVALID", "agent"],
    ["PROVIDER_ENDPOINT_NOT_FOUND", "agent"], ["PROVIDER_QUOTA_EXHAUSTED", "agent"],
  ]) {
    test(`${surface}: ${code} opens the owning settings page without replaying`, () => {
      const f = fixture(surface, code, true, false);
      const settings = f.buttons.find(button => button.props.children === "errors.action.openSettings");
      assert.ok(settings, "existing settings button is available");
      assert.equal(f.buttons.some(button => button.props.children === "errors.action.retry"), false);
      settings.props.onClick();
      assert.deepEqual(f.calls, [["tab", tab], ["page", "settings"]]);
    });
  }
  test(`${surface}: transient failure uses the existing retry action only while idle`, () => {
    const f = fixture(surface, "TIMEOUT", true, false);
    f.buttons.find(button => button.props.children === "errors.action.retry").props.onClick();
    assert.deepEqual(f.calls, surface === "card" ? [["retryMessage", "failed-message"]] : [["retryLast"]]);
    assert.equal(f.buttons.some(button => button.props.children === "errors.action.openSettings"), false);
    const busy = fixture(surface, "TIMEOUT", true, true);
    assert.equal(busy.buttons.some(button => button.props.children === "errors.action.retry"), false);
  });
  test(`${surface}: terminal errors do not invent a replay or settings action`, () => {
    for (const code of ["INTERNAL", "UNKNOWN_ERROR", "TURN_ABORTED"]) {
      const f = fixture(surface, code, false, false);
      assert.equal(f.buttons.some(button => ["errors.action.retry", "errors.action.openSettings"].includes(button.props.children)), false);
      assert.deepEqual(f.calls, []);
    }
  });
}
