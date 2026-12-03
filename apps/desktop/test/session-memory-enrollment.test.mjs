import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(
  new URL("../electron/main/services/session-memory-enrollment.ts", import.meta.url),
  "utf8",
);
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const mod = { exports: {} };
new Function("exports", "module", js)(mod.exports, mod);
const { enrollNewSessionMemory } = mod.exports;

test("enrolls a newly created session via sessionEnrollment without touching enabled", async () => {
  const calls = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      return { enabled: true, sessionIds: ["sess-new"] };
    },
  };
  const ok = await enrollNewSessionMemory(host, "sess-new");
  assert.equal(ok, true);
  assert.deepEqual(calls, [
    {
      method: "memory.settings.set",
      params: { sessionEnrollment: { id: "sess-new", enrolled: true } },
    },
  ]);
});

test("falls back to trimming sessionIds to 99 + new when the 100-slot list is full", async () => {
  const calls = [];
  const full = Array.from({ length: 100 }, (_, i) => `old-${i}`);
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      if (method === "memory.settings.set" && params.sessionEnrollment) {
        throw new Error("at most 100 test sessions");
      }
      if (method === "memory.settings.get") {
        return { enabled: true, sessionIds: full };
      }
      return { enabled: true, sessionIds: params.sessionIds };
    },
  };
  const ok = await enrollNewSessionMemory(host, "sess-101");
  assert.equal(ok, true);
  assert.equal(calls.length, 3);
  assert.equal(calls[2].params.sessionIds.length, 100);
  assert.equal(calls[2].params.sessionIds[0], "old-1");
  assert.equal(calls[2].params.sessionIds.at(-1), "sess-101");
});

test("swallows host errors gracefully so session creation is never blocked", async () => {
  const reported = [];
  const host = {
    async call() {
      throw new Error("host down");
    },
  };
  const ok = await enrollNewSessionMemory(host, "sess-fail", (err) => reported.push(err));
  assert.equal(ok, false);
  assert.equal(reported.length, 1);
});
