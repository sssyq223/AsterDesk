import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const [threadStyles, sessionStyles] = await Promise.all([
  readFile(new URL("../../../packages/chat-ui/src/sidebar.css", import.meta.url), "utf8"),
  readFile(new URL("../src/styles/sessions.css", import.meta.url), "utf8"),
]);

test("standalone sessions keep natural height within the shared sidebar scroller", () => {
  const body = threadStyles.match(
    /\.sidebar-session-group-body\.standalone\s*\{([\s\S]*?)\}/,
  )?.[1] ?? "";
  const section = `${threadStyles}\n${sessionStyles}`.match(
    /\.sidebar-standalone-sessions\s*\{([\s\S]*?)\}/,
  )?.[1] ?? "";

  assert.match(body, /flex:\s*0 0 auto/);
  // Clip, not visible: the section animates its height when it collapses, and a
  // visible overflow left the shut rows painting over the section below.
  assert.match(body, /overflow:\s*clip/);
  assert.doesNotMatch(body, /max-height/);
  assert.match(section, /min-width:\s*0/);
  assert.match(section, /flex:\s*0 0 auto/);
});
