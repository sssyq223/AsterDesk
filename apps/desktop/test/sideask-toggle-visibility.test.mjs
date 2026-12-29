import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const readSource = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const source = readSource("../src/components/SideAskPanel.tsx");
const shell = readSource("../src/features/app/AppShell.tsx");
const styles = readSource("../src/styles/chat-shell.css");

test("SideAsk uses the shared work panel without a standalone toggle or resize handle", () => {
  assert.doesNotMatch(source, /sideask-panel-toggle|sideask-resize/);
  assert.doesNotMatch(shell, /<SideAskPanel/);
  assert.doesNotMatch(styles, /\.sideask-panel-toggle|\.sideask-resize/);
  assert.match(shell, /app-work-panel-toggle no-drag/);
  assert.match(shell, /<IconPanel/);
});

test("the panel content remains scoped to the active parent session", () => {
  assert.match(source, /storedTarget\?\.sessionId === activeSessionId \? storedTarget : null/);
  assert.match(source, /parent && parent.sessionId === activeSessionId && parent.question/);
});
