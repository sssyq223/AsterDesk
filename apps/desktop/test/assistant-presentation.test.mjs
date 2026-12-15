import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  rememberAssistantSessionId,
  resetAssistantPresentationCache,
  syncAssistantSessionIds,
  useAssistantPresentation,
} = await import("../src/lib/assistant-presentation.ts");

function Probe({ sessionId }) {
  return React.createElement("span", null, useAssistantPresentation(sessionId) ? "assistant" : "ordinary");
}

test("assistant presentation resolves synchronously on frame 0 once seeded or synced", () => {
  resetAssistantPresentationCache();
  assert.equal(renderToStaticMarkup(React.createElement(Probe, { sessionId: "assistant-1" })), "<span>ordinary</span>");

  rememberAssistantSessionId("assistant-1");
  assert.equal(renderToStaticMarkup(React.createElement(Probe, { sessionId: "assistant-1" })), "<span>assistant</span>");
  assert.equal(renderToStaticMarkup(React.createElement(Probe, { sessionId: "worker-1" })), "<span>ordinary</span>");

  // Authoritative snapshot replacement keeps active/historical assistant IDs and drops replaced ones.
  syncAssistantSessionIds({ primarySessionId: "assistant-2", sessions: [{ sessionId: "assistant-2" }] });
  assert.equal(renderToStaticMarkup(React.createElement(Probe, { sessionId: "assistant-1" })), "<span>ordinary</span>");
  assert.equal(renderToStaticMarkup(React.createElement(Probe, { sessionId: "assistant-2" })), "<span>assistant</span>");
  resetAssistantPresentationCache();
});

test("assistant message composer places image attachments strictly above the input row", () => {
  const css = readFileSync(new URL("../src/components/assistant-identity.css", import.meta.url), "utf8");
  const attachmentsRow = Number(css.match(/\.assistant-message-composer > \.composer-image-attachments\s*\{[^}]*grid-row:\s*(\d+)/)?.[1]);
  const inputRow = Number(css.match(/\.assistant-message-composer \.composer-input-wrap\s*\{[^}]*grid-row:\s*(\d+)/)?.[1]);
  const leftRow = Number(css.match(/\.assistant-message-composer \.composer-left\s*\{[^}]*grid-row:\s*(\d+)/)?.[1]);
  const rightRow = Number(css.match(/\.assistant-message-composer \.composer-right\s*\{[^}]*grid-row:\s*(\d+)/)?.[1]);
  assert.ok(Number.isFinite(attachmentsRow) && Number.isFinite(inputRow));
  assert.ok(attachmentsRow < inputRow, `expected attachments row (${attachmentsRow}) above input row (${inputRow})`);
  assert.equal(leftRow, inputRow);
  assert.equal(rightRow, inputRow);
});
