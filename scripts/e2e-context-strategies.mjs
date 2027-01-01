#!/usr/bin/env node
/** Offline Host + bound sidecar + trusted strategy + provider-wire journey. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HostProcess } from "../packages/host-runtime/dist/host-process.js";
import { SessionSidecarPool } from "../packages/host-runtime/dist/session-sidecar-pool.js";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const binaryPath = resolve(process.env.ASTERDESK_HOST_BIN ?? join(
  process.env.CARGO_TARGET_DIR ?? join(root, "target"), "debug",
  "asterdesk-host-core" + (process.platform === "win32" ? ".exe" : ""),
));
const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "context-strategies-"));
const dataDir = join(directory, "data");
const pluginDir = join(directory, "plugin");
const pluginId = "fixture.context";
const strategyId = "notes";
const selected = `plugin:${pluginId}/${strategyId}`;
const declaration = { id: strategyId, name: "Fixture notes", apiVersion: 1 };
const env = {
  HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
  XDG_CONFIG_HOME: directory, XDG_DATA_HOME: directory, ASTERDESK_DATA_DIR: dataDir,
  PI_SCRATCH_DIR: directory, NO_PROXY: "127.0.0.1,localhost",
};
let host;
let sidecar;
let wire = [];
let providerError;
const server = createServer(async (req, res) => {
  try {
    let body = "";
    for await (const chunk of req) body += chunk;
    wire.push(JSON.parse(body));
    const base = { id: randomUUID(), object: "chat.completion.chunk", created: 1, model: "fixture" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: "Fixture answer." }, null], [{}, "stop"]]) {
      res.write("data: " + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  } catch (error) {
    providerError ??= error;
    res.writeHead(400);
    res.end("Invalid fixture request");
  }
});

async function startHost() {
  host = new HostProcess({ binaryPath, dataDir, env, onStderr: () => {} });
  await host.handshake();
}
async function append(sessionId, id, role, content) {
  await host.call("session.appendMessage", {
    sessionId, message: { id, role, content, status: "complete", createdAt: "2027-01-01T00:00:00Z" },
  });
}
async function session() {
  const { session } = await host.call("session.create", { title: "Strategy fixture", mode: "agent", projectPath: directory });
  await append(session.id, "old-user", "user", "OLD_QUESTION_MARKER");
  await append(session.id, "old-answer", "assistant", "OLD_ANSWER_MARKER");
  await append(session.id, "recent-user", "user", "Recent question");
  await append(session.id, "recent-answer", "assistant", "Recent answer");
  return session.id;
}
async function prompt(sessionId, contextStrategy, trustedExtensions) {
  wire = [];
  providerError = undefined;
  sidecar = new SessionSidecarPool({
    launch: { command: process.execPath, args: [join(root, "packages/agent-runtime/dist/sidecar.js")],
      cwd: directory, env: { ...process.env, ...env } },
    onStderr: line => { if (/error|failed/i.test(line)) console.error(line); },
  });
  sidecar.setHost(host);
  let timeout;
  try {
    let done;
    const ended = new Promise(resolve => { done = resolve; });
    const events = [];
    sidecar.onNotification((method, envelope) => {
      if (method !== "agent.event" || envelope.sessionId !== sessionId) return;
      events.push(envelope.event);
      if (envelope.event.type === "agent_end") done();
    });
    await Promise.race([(async () => {
      const response = await sidecar.call("agent.prompt", {
        sessionId, contextStrategy, trustedExtensions, mode: "agent", thinkingLevel: "off",
        projectPath: directory, content: "CURRENT_TASK_MARKER", turnId: randomUUID(),
        provider: { id: "fixture", name: "Fixture", modelId: "fixture", apiKey: "", authKind: "none",
          apiStyle: "openai-chat", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          supportsReasoning: false, supportedThinkingLevels: ["off"] },
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      });
      assert.equal(response.accepted, true);
      await ended;
    })(), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error("strategy prompt did not settle")), 30_000); })]);
    if (providerError) throw providerError;
    assert.equal(wire.length, 1, "one model request, no retry");
    assert.ok(events.some(event => event.type === "message_end" && event.message?.content === "Fixture answer."));
    const text = JSON.stringify(wire[0].messages);
    assert.ok(text.includes("CURRENT_TASK_MARKER"), "current task remains protected");
    return text;
  } finally {
    clearTimeout(timeout);
    await sidecar.dispose();
    sidecar = undefined;
  }
}

try {
  await mkdir(pluginDir);
  await writeFile(join(pluginDir, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id: pluginId, name: "Context fixture", version: "1.0.0", main: "main.cjs",
    permissions: ["agent.extension"],
    contributes: { agentExtensions: ["strategy.mjs"], contextStrategies: [declaration] },
  }));
  await writeFile(join(pluginDir, "main.cjs"), "module.exports = {};\n");
  await writeFile(join(pluginDir, "strategy.mjs"), `export default function(pi) {
    pi.registerContextStrategy({ id: "notes", async project(request, ctx) {
      const page = await ctx.history.read();
      if (!page.messages.some(row => row.text.includes("OLD_ANSWER_MARKER"))) throw new Error("Missing durable history");
      const counter = Number(await ctx.state.get("counter") ?? "0") + 1;
      await ctx.state.set("counter", String(counter));
      return { operations: [{ kind: "summarize", ids: request.entries.filter(e => e.removable).map(e => e.id), text: "STRATEGY_COUNTER_" + counter }] };
    } });
  }`);
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  await startHost();
  await host.call("plugins.installFromPath", { path: pluginDir, enable: true, grantedPermissions: ["agent.extension"] });
  const { plugins } = await host.call("plugins.list", {});
  const plugin = plugins.find(item => item.id === pluginId);
  assert.ok(plugin?.path, "Host installed the trusted fixture");
  assert.deepEqual(plugin.contextStrategies, [declaration]);
  const entry = join(plugin.path, "strategy.mjs");
  const extensions = [{ id: entry, entry, root: plugin.path, label: plugin.name, source: "plugin",
    pluginId, contextStrategies: [declaration] }];
  const first = await session();
  for (const choice of [undefined, "pi-desktop"]) {
    assert.ok((await prompt(first, choice, extensions)).includes("OLD_ANSWER_MARKER"));
  }
  console.log("PASS missing/default selection preserves the native provider history");
  await host.call("settings.set", { contextStrategy: selected });
  const projected = await prompt(first, selected, extensions);
  assert.ok(!projected.includes("OLD_ANSWER_MARKER"), "history is projected only for the provider");
  assert.ok(projected.includes("STRATEGY_COUNTER_1"), "registered strategy and Host state are active");
  const { session: persisted } = await host.call("session.getContext", { id: first });
  assert.ok(persisted.messages.some(row => row.id === "old-answer" && row.content === "OLD_ANSWER_MARKER"));
  assert.ok(!persisted.compaction, "projection does not install a checkpoint");
  console.log("PASS real strategy reads Host history, stages state, and leaves transcript/checkpoint intact");
  await host.dispose();
  await startHost();
  assert.ok((await prompt(first, selected, extensions)).includes("STRATEGY_COUNTER_2"));
  const other = await session();
  assert.ok((await prompt(other, selected, extensions)).includes("STRATEGY_COUNTER_1"));
  console.log("PASS Host restart restores state and another session gets an isolated state");
  await host.call("plugins.revokePermissions", { id: pluginId, permissions: ["agent.extension"] });
  const fallback = await prompt(first, selected, extensions);
  assert.ok(fallback.includes("OLD_ANSWER_MARKER"));
  assert.ok(!fallback.includes("STRATEGY_COUNTER_"));
  await assert.rejects(host.call("contextStrategy.open", { sessionId: first, pluginId, strategyId, sourceGeneration: 1000000, leaseGeneration: 1, leaseId: randomUUID() }), { errorCode: "INVALID_PARAMS" });
  await host.call("plugins.grantPermissions", { id: pluginId, permissions: ["agent.extension"] });
  assert.ok((await prompt(first, selected, extensions)).includes("STRATEGY_COUNTER_3"), "revoked attempt did not write state");
  console.log("PASS live trust revocation denies state and falls back without advancing it");

  const identity = { sessionId: first, pluginId, strategyId, sourceGeneration: 1000000, leaseGeneration: 1, leaseId: randomUUID() };
  await host.call("contextStrategy.open", identity);
  let operation = { operationGeneration: 1, operationId: randomUUID() };
  await host.call("contextStrategy.begin", { ...identity, ...operation });
  const cached = await host.call("contextStrategy.read", { ...identity, ...operation });
  assert.equal(cached.values.counter, "3");
  const late = { ...identity, ...operation, ...cached, values: { counter: "999" } };
  await host.call("contextStrategy.cancel", { ...identity, ...operation });
  await assert.rejects(host.call("contextStrategy.write", late), { errorCode: "INVALID_PARAMS" });
  operation = { operationGeneration: 2, operationId: randomUUID() };
  await host.call("contextStrategy.begin", { ...identity, ...operation });
  assert.equal((await host.call("contextStrategy.read", { ...identity, ...operation })).values.counter, "3");
  await host.call("settings.set", { contextStrategy: "pi-desktop" });
  await host.call("contextStrategy.validate", { ...identity, ...operation, ...cached });
  await assert.rejects(host.call("contextStrategy.open", { ...identity, leaseGeneration: 2, leaseId: randomUUID() }), { errorCode: "INVALID_PARAMS" });
  await host.call("contextStrategy.close", identity);
  await host.call("contextStrategy.close", identity);
  await assert.rejects(host.call("contextStrategy.read", { ...identity, ...operation }), { errorCode: "INVALID_PARAMS" });

  await host.call("settings.set", { contextStrategy: selected });
  for (let leaseGeneration = 2; leaseGeneration <= 42; leaseGeneration++) {
    const fresh = { ...identity, leaseGeneration, leaseId: randomUUID() };
    await host.call("contextStrategy.open", fresh);
    if (leaseGeneration === 2) {
      for (let operationGeneration = 1; operationGeneration <= 140; operationGeneration++) {
        const turn = { ...fresh, operationGeneration, operationId: randomUUID() };
        await host.call("contextStrategy.begin", turn);
        await host.call("contextStrategy.cancel", turn);
      }
    }
    await host.call("contextStrategy.close", fresh);
  }
  await assert.rejects(host.call("contextStrategy.open", identity), { errorCode: "INVALID_PARAMS" });
  await assert.rejects(host.call("contextStrategy.write", late), { errorCode: "INVALID_PARAMS" });
  console.log("PASS repeated cancellation and runtime acquisition do not exhaust replay fences");
  await host.call("settings.set", { contextStrategy: "pi-desktop" });
  assert.ok((await prompt(first, "pi-desktop", extensions)).includes("OLD_ANSWER_MARKER"));
  console.log("PASS acknowledged cancellation/disposal fence late writes; selection binds at acquisition and default restores history");
} finally {
  await sidecar?.dispose();
  await host?.dispose();
  server.closeAllConnections();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
