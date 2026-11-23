import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
const require = createRequire(import.meta.url);
const { parse } = createRequire(require.resolve("vite"))("postcss");
const desktopCss = readFileSync(new URL("../src/styles/messages.css", import.meta.url), "utf8");
assert.ok(desktopCss.includes('@import "@asterdesk/chat-ui/messages.css"'));
const css = parse(readFileSync(new URL("../../../packages/chat-ui/src/messages.css", import.meta.url), "utf8") + "\n" + desktopCss);
for (const role of ["user", "session-message"]) test(`extra spacing belongs only to ${role} rows immediately after settled turns`, () => {
  const selector = `.assistant-turn[data-turn-settled="true"] + .message-row.${role}`;
  const rules = [];
  css.walkRules(rule => { if (rule.selectors.includes(selector)) rules.push(rule); });
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0].nodes.filter(n => n.type === "decl").map(n => [n.prop,n.value]), [["margin-top","50px"]]);
  const source = readFileSync(new URL("../src/features/chat/transcript/AssistantTurn.tsx", import.meta.url), "utf8");
  assert.ok(source.includes('data-turn-settled={!isActive ? "true" : undefined}'));
});
