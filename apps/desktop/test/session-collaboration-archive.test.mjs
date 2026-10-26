import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { visibleCreatedSessions } = await import("../src/features/sessions/session-collaboration-view.ts");
test("archived relationships are hidden without deleting their source records", () => {
  const refs = [{sessionId:"active"},{sessionId:"archived"},{sessionId:"unloaded"},{sessionId:"missing"}];
  assert.deepEqual(visibleCreatedSessions(refs,{unloaded:{archived:true}},[{id:"archived",archived:true}]),[refs[0],refs[3]]);
  assert.equal(refs.length,4);
});
test("local restore overrides a stale archived summary and archive changes apply immediately", () => {
  const refs=[{sessionId:"a"}]; const sessions=[{id:"a",archived:true}];
  assert.deepEqual(visibleCreatedSessions(refs,{a:{archived:false}},sessions),refs);
  assert.deepEqual(visibleCreatedSessions(refs,{a:{archived:true}},sessions),[]);
  assert.deepEqual(visibleCreatedSessions(undefined,{},[]),[]);
});
