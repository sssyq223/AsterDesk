import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {sanitizeMobilePerformance} = await import("../electron/main/mobile-performance-diagnostics.ts");

test("mobile performance trace keeps only identities and finite timing values", () => {
  const row = sanitizeMobilePerformance({event:"snapshot-applied",at:123,sessionId:"s",turnId:"t",previousStartedAt:1000,startedAt:5000,durationMs:42,count:12,text:"private message",draft:"private draft",dataUrl:"private image",error:new Error("private")});
  assert.deepEqual(row,{event:"snapshot-applied",at:123,sessionId:"s",turnId:"t",previousStartedAt:1000,startedAt:5000,durationMs:42,count:12});
  assert.equal(sanitizeMobilePerformance(null),null);
  assert.equal(sanitizeMobilePerformance({event:"message with text"}),null);
  const invalid=sanitizeMobilePerformance({event:"longtask",durationMs:Infinity,count:NaN,sessionId:"s".repeat(300)});
  assert.equal(invalid.sessionId.length,128);assert.equal(invalid.durationMs,undefined);assert.equal(invalid.count,undefined);
});
