import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");
const hostEntry = fileURLToPath(new URL("../electron/main/plugin-host-process.mjs", import.meta.url));
const { sessionObservationScope } = await import("../electron/main/plugin-session-observation.ts");
const id = "demo.observer";
const start = "session:turnStarted";
const saved = "session:userMessagePersisted";
const end = "session:turnEnded";
const turn = { sessionId: "s", turnId: "t" };
const row = { ...turn, messageId: "m" };
const terminal = { ...turn, reason: "completed" };

// Use the old terminal event as a FIFO fence to prove non-delivery without sleeps.
test("process observation follows scope and grants; the old end event survives revocation", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "observe-"));
  const grants = ["session.observe", "session.read.all"];
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: id, version: "1.0.0", main: "main.cjs", permissions: grants,
  }));
  writeFileSync(join(dir, "main.cjs"), `
    exports.onLoad = async () => {
      const seen = [];
      for (const name of ["session:turnStarted", "session:userMessagePersisted"]) {
        pi.events.on(name, (...args) => seen.push([name, ...args]));
      }
      const app = await pi.app.getCapabilities();
      const net = await pi.net.getCapabilities();
      const denied = await pi.net.fetch({ url: "https://example.invalid" }).then(() => false, e => e.code);
      pi.events.on("session:turnEnded", payload => pi.ui.showToast(JSON.stringify({
        app, net, denied, seen: seen.splice(0), payload,
      })));
    };
  `);
  const scopes = new Map([[id, { mode: "projects", projects: ["D:/A"] }]]);
  const projects = new Map([["s", "D:/A"], ["other", "D:/B"], ["loose", null]]);
  let fence;
  const runtime = new PluginRuntime({
    hostEntry,
    spawnProcess({ entry }) {
      const child = fork(entry, [], { execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"] });
      return {
        postMessage: message => child.connected && child.send(message),
        onMessage: handler => child.on("message", handler),
        onExit: handler => child.on("exit", handler),
        kill: () => child.kill(),
      };
    },
    canObserveSession: sessionObservationScope(projects, scopes),
    showToast: message => fence.resolve(JSON.parse(message)),
  });
  t.after(async () => {
    await runtime.disposeAll();
    rmSync(dir, { recursive: true, force: true });
  });
  async function collect() {
    fence = Promise.withResolvers();
    runtime.broadcastEvent(end, [terminal]);
    const result = await fence.promise;
    assert.deepEqual(result.payload, terminal);
    return result;
  }
  await runtime.loadFromPath(dir, grants);
  for (const sessionId of ["other", "unknown", "loose"]) {
    runtime.broadcastEvent(start, [{ ...turn, sessionId }]);
    runtime.broadcastEvent(saved, [{ ...row, sessionId }]);
  }
  runtime.broadcastEvent(start, [{ ...turn, turnId: " " }]);
  runtime.broadcastEvent(saved, [turn]);
  runtime.broadcastEvent(start, [{ ...row, text: "private" }, "private"]);
  runtime.broadcastEvent(saved, [{ ...row, path: "private" }, "private"]);
  const result = await collect();
  assert.deepEqual(result.app, { sessionTurnStarted: true, sessionUserMessagePersisted: true, sessionOpenActivatesWindow: true });
  assert.deepEqual(result.net, { fetchRedirectModes: ["follow", "error", "manual"], binaryResponseBody: true, maxResponseBodyBytes: 16777216 });
  assert.equal(result.denied, "PERMISSION_DENIED");
  assert.deepEqual(result.seen, [[start, turn], [saved, row]]);
  scopes.delete(id);
  runtime.broadcastEvent(saved, [row]);
  scopes.set(id, { mode: "global", projects: [] });
  projects.delete("s");
  runtime.broadcastEvent(start, [turn]);
  projects.set("s", null);
  runtime.broadcastEvent(start, [turn]);
  assert.deepEqual((await collect()).seen, [[start, turn]]);
  await runtime.loadFromPath(dir, ["session.read.all"]);
  runtime.broadcastEvent(start, [turn]);
  runtime.broadcastEvent(saved, [row]);
  const revoked = await collect();
  assert.deepEqual(revoked.app, { sessionTurnStarted: false, sessionUserMessagePersisted: false, sessionOpenActivatesWindow: true });
  assert.deepEqual(revoked.seen, []);
});
