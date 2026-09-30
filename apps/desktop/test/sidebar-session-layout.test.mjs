import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const [threadStyles, sessionStyles] = await Promise.all([
  readFile(new URL("../src/styles/sidebar-threads.css", import.meta.url), "utf8"),
  readFile(new URL("../src/styles/sessions.css", import.meta.url), "utf8"),
]);

test("standalone sessions use all space above the sidebar footer", () => {
  const body = threadStyles.match(
    /\.sidebar-session-group-body\.standalone\s*\{([\s\S]*?)\}/,
  )?.[1] ?? "";
  const section = `${threadStyles}\n${sessionStyles}`.match(
    /\.sidebar-standalone-sessions\s*\{([\s\S]*?)\}/,
  )?.[1] ?? "";

  assert.match(body, /flex:\s*1 1 auto/);
  assert.doesNotMatch(body, /max-height/);
  assert.match(section, /min-height:\s*0/);
  assert.match(section, /flex:\s*1 1 auto/);
});
