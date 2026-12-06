import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import i18next from "i18next";

function load(url, mocks = {}) {
  const exports = {};
  const code = ts.transpileModule(readFileSync(url, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  new Function("require", "exports", code)(
    (name) => mocks[name] ?? load(new URL(name, url)), exports,
  );
  return exports;
}

const { notificationFailureBody } = load(new URL("../src/lib/notification-copy.ts", import.meta.url));

for (const locale of ["en", "zh-CN"]) {
  const catalog = load(new URL(`../../../packages/i18n/src/locales/${locale}/index.ts`, import.meta.url)).default;
  const i18n = i18next.createInstance();
  await i18n.init({ lng: locale, resources: { [locale]: { translation: catalog } } });

  test(`${locale}: known failures explain the cause without exposing a raw error code`, () => {
    for (const code of ["MUTATION_RETRY_BUDGET_EXHAUSTED", "NETWORK_ERROR", "PROVIDER_UNAUTHORIZED",
      "INTERNAL", "UNKNOWN_ERROR", "PROVIDER_REQUEST_INVALID", "PROVIDER_ENDPOINT_NOT_FOUND",
      "PROVIDER_QUOTA_EXHAUSTED", "NETWORK_CONFIGURATION_ERROR", "PAYLOAD_TOO_LARGE"]) {
      const body = notificationFailureBody(i18n.t, code);
      assert.ok(body.includes(catalog.errors[code]));
      assert.ok(body.includes(catalog.notifications.openDetails));
      assert.ok(!body.includes(code));
      assert.ok(body.length <= 240, "native notification clipping must not hide the next step");
    }
  });

  test(`${locale}: missing, unknown, and malformed codes fall back to a readable message`, () => {
    for (const code of [undefined, null, "", "NEW_UNKNOWN_ERROR", "errors.NETWORK_ERROR", "<raw payload>"]) {
      assert.equal(notificationFailureBody(i18n.t, code), catalog.notifications.failedBody);
    }
  });

  test(`${locale}: interactive prompts keep their question and provide actionable approval text`, () => {
    const delivered = [];
    const { createInteractivePromptNotifier } = load(
      new URL("../src/stores/runtime/notification-runtime.ts", import.meta.url),
      { i18next: i18n, "../../lib/api": { api: { showNativeNotification: async (item) => delivered.push(item) } } },
    );
    const notify = createInteractivePromptNotifier(() => ({ sessions: [{ id: "session", title: "Example" }] }));
    notify("session", "ask", { question: "Which folder?" });
    notify("session", "ask", { question: "  " });
    notify("session", "permission", { toolName: "Bash", requestId: "permission-request" });
    notify("session", "permission");
    notify("session", "plan");
    assert.equal(delivered[0].body, "Which folder?");
    assert.equal(delivered[1].body, catalog.notifications.askBodyFallback);
    assert.equal(delivered[2].body, i18n.t("notifications.permissionBody", { toolName: "Bash" }));
    assert.equal(delivered[2].id, "permission-request");
    assert.equal(delivered[3].body, catalog.notifications.permissionBodyFallback);
    assert.equal(delivered[4].body, catalog.notifications.planApprovalBody);
    assert.ok(delivered.every((item) => item.sessionId === "session" && item.kind === "interactive"));
  });
}
