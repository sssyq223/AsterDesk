import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createPluginRunService } = await import("../electron/main/services/plugin-run-service.ts");

const deferred = () => { let resolve; let reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));
const completed = (extra = {}) => ({ runId: "forged", text: "answer", stopReason: "completed", turns: 1, toolCalls: 0, usage: { inputTokens: 4, outputTokens: 2, incomplete: false }, ...extra });
function harness(options = {}) {
  const calls = [];
  const sent = [];
  const events = [];
  const started = deferred();
  const controller = new AbortController();
  let callbacks;
  let control;
  let closed = 0;
  let unsubscribed = 0;
  let current = true;
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      calls.push({ method, params });
      if (options.calls?.[method]) return options.calls[method](params);
      if (method === "pluginAgent.begin") return { leaseId: "lease-1", tools: params.tools.map(name => ({ name, description: name, parameters: { type: "object" } })) };
      if (method === "settings.get") return { defaultProviderId: "unrelated" };
      if (method === "pluginAgent.execute") return { ok: true, content: "file contents" };
      return { ok: true };
    },
  };
  let activeHost = host;
  const launch = { providerId: "provider", modelId: "org/model", sidecarParams: { thinkingLevel: "high", provider: {
    id: "provider", name: "Provider", modelId: "org/model", apiKey: "private-api-token", authKind: "apiKey", supportsReasoning: true, supportedThinkingLevels: ["off", "high"], headers: { Authorization: "Bearer private-header" },
  }, projectInstructions: "must not be inherited", pluginTools: [{ name: "Bash" }], trustedExtensions: ["private"] } };
  options.mutateLaunch?.(launch);
  const service = createPluginRunService({
    getHost: () => activeHost,
    async resolveAgentRuntimeLaunch(...args) {
      calls.push({ method: "launch", params: args });
      if (options.launch) return options.launch(...args);
      return launch;
    },
    vendorOAuth: { async resolveAuth(providerId) {
      calls.push({ method: "auth", params: providerId });
      return options.auth ? options.auth(providerId) : { apiKey: "oauth-access-token" };
    } },
    createTransport(next) {
      callbacks = next;
      return { send(message) { sent.push(message); if (message.type === "start") started.resolve(message); options.onSend?.(message, next); }, close() { closed += 1; } };
    },
  });
  const context = {
    runId: "run-1", pluginId: "demo.plugin", root: "D:/project", signal: controller.signal,
    assertCurrent() { if (!current) throw Object.assign(new Error("private grant detail"), { code: "PERMISSION_DENIED" }); },
    onEvent(event) { events.push(event); options.onEvent?.(event); },
    onControl(handler) { control = handler; options.onControl?.(handler); return () => { unsubscribed += 1; control = undefined; }; },
  };
  return {
    calls, sent, events, controller, started: started.promise, launch,
    run: (input = {}, ctx = {}) => service.run({ modelKey: "provider/org/model", thinkingLevel: "high", messages: [{ role: "user", content: "Read the explicit file." }], timeoutMs: 30_000, ...input }, { ...context, ...ctx }),
    emit: message => callbacks.onMessage(message),
    error: code => callbacks.onError(code),
    control: command => control(command),
    replaceHost: () => { activeHost = { isAvailable: () => true, call: () => assert.fail("replacement host must not receive RPC") }; },
    revoke: () => { current = false; },
    closed: () => closed,
    unsubscribed: () => unsubscribed,
  };
}

test("explicit user path resolves exact provider, leases native tool, relays events and ends lease", async () => {
  const h = harness();
  const done = h.run({ tools: ["Read"], system: "Only this system." });
  const start = await h.started;
  assert.equal(start.provider.apiKey, "private-api-token");
  assert.equal(start.thinkingLevel, "high");
  assert.deepEqual(start.tools.map(tool => tool.name), ["Read"]);
  assert.equal(start.projectInstructions, undefined);
  assert.equal(start.trustedExtensions, undefined);
  const launchCall = h.calls.find(call => call.method === "launch").params;
  assert.deepEqual(launchCall, ["plugin-run:run-1", {}, { defaultProviderId: "unrelated" }, { mode: "agent", providerId: "provider", modelId: "org/model", thinkingLevel: "high" }]);
  assert.deepEqual(h.calls[0], { method: "pluginAgent.begin", params: { pluginId: "demo.plugin", runId: "run-1", root: "D:/project", readOnly: true, tools: ["Read"], timeoutMs: 30_000 } });
  h.emit({ type: "tool", id: "tool-1", name: "Read", args: { path: "README.md" } });
  await flush();
  assert.deepEqual(h.sent.at(-1), { type: "toolResult", id: "tool-1", result: { ok: true, content: "file contents" } });
  assert.deepEqual(h.calls.find(call => call.method === "pluginAgent.execute").params, { leaseId: "lease-1", toolCallId: "tool-1", toolName: "Read", args: { path: "README.md" } });
  h.emit({ type: "event", event: { type: "text", text: "answer", runId: "forged", secret: "must not pass" } });
  h.emit({ type: "result", result: completed({ toolCalls: 1 }) });
  assert.deepEqual(await done, completed({ runId: "run-1", toolCalls: 1 }));
  assert.deepEqual(h.events, [{ runId: "run-1", type: "text", text: "answer" }]);
  assert.equal(h.closed(), 1);
  assert.equal(h.unsubscribed(), 1);
  assert.deepEqual(h.calls.at(-1), { method: "pluginAgent.end", params: { leaseId: "lease-1" } });
});

test("no-tool runs still obtain a grant lease and project no unknown context", async () => {
  const h = harness();
  const done = h.run({ sessionId: "private-chat", includeSessionContext: true, onEvent: () => {}, background: true }, { root: null });
  const start = await h.started;
  assert.equal(h.calls[0].method, "pluginAgent.begin");
  assert.equal(h.calls[0].params.root, undefined);
  assert.deepEqual(start.tools, []);
  assert.equal(start.input.sessionId, undefined);
  assert.equal(start.input.includeSessionContext, undefined);
  assert.equal(start.input.background, undefined);
  assert.equal(start.input.onEvent, undefined);
  h.emit({ type: "result", result: completed() });
  assert.equal((await done).stopReason, "completed");
});

test("start precedes queued controls; explicit editing grant and tagged sends survive projection", async () => {
  const messages = [{ id: "message-1", role: "user", content: "Continue." }];
  const h = harness({ onControl(handler) { handler({ action: "pause" }); handler({ action: "send", messages }); handler({ action: "resume" }); } });
  const done = h.run({ tools: ["Write"], permissionMode: "acceptEdits", scope: { readOnly: false, paths: ["D:/project/sub"] } });
  const start = await h.started;
  assert.equal(h.calls[0].params.readOnly, false);
  assert.deepEqual(h.calls[0].params.paths, ["D:/project/sub"]);
  assert.equal(start.input.permissionMode, "acceptEdits");
  assert.deepEqual(h.sent.map(message => message.type), ["start", "control", "control", "control"]);
  assert.deepEqual(h.sent[2], { type: "control", action: "send", messages });
  h.emit({ type: "result", result: completed({ undeliveredMessageIds: ["forged", "message-1", "message-1"], pendingMessageCount: 9000 }) });
  const result = await done;
  assert.deepEqual(result.undeliveredMessageIds, ["message-1"]);
  assert.equal(result.pendingMessageCount, 1);
});

test("grant denial before launch is terminal and raw host errors never escape", async () => {
  const h = harness({ calls: { "pluginAgent.begin": () => { throw Object.assign(new Error("credential=private-token"), { code: "PERMISSION_DENIED", details: "private" }); } } });
  const result = await h.run();
  assert.equal(result.stopReason, "denied");
  assert.equal(result.error.code, "PERMISSION_DENIED");
  assert.equal(JSON.stringify(result).includes("private"), false);
  assert.equal(h.sent.length, 0);
});

for (const [name, mutate] of [
  ["provider", launch => { launch.providerId = "other"; }],
  ["model", launch => { launch.sidecarParams.provider.modelId = "other"; }],
  ["thinking", launch => { launch.sidecarParams.thinkingLevel = "off"; }],
  ["extension", launch => { launch.sidecarParams.provider.extensionAgentKey = "extension"; }],
]) test(`rejects silent ${name} rebinding and revokes the lease`, async () => {
  const h = harness({ mutateLaunch: mutate });
  const result = await h.run();
  assert.equal(result.error.code, "MODEL_UNAVAILABLE");
  assert.equal(h.sent.length, 0);
  assert.equal(h.calls.at(-1).method, "pluginAgent.end");
});

test("abort during lease begin returns promptly and revokes a late lease on the captured host", async () => {
  const begin = deferred();
  const ended = deferred();
  const h = harness({ calls: { "pluginAgent.begin": () => begin.promise, "pluginAgent.end": params => { ended.resolve(params); return { ok: true }; } } });
  const done = h.run();
  h.controller.abort();
  assert.equal((await done).stopReason, "cancelled");
  h.replaceHost();
  begin.resolve({ leaseId: "late-lease", tools: [] });
  assert.deepEqual(await ended.promise, { leaseId: "late-lease" });
  assert.equal(h.sent.length, 0);
});

test("abort terminates the child and revokes while an execution RPC is still pending", async () => {
  const execute = deferred();
  const entered = deferred();
  const h = harness({ calls: { "pluginAgent.execute": () => { entered.resolve(); return execute.promise; } } });
  const done = h.run({ tools: ["Read"] });
  await h.started;
  h.emit({ type: "tool", id: "tool-1", name: "Read", args: {} });
  await entered.promise;
  h.controller.abort();
  assert.equal(h.closed(), 1);
  assert.equal(h.calls.at(-1).method, "pluginAgent.end");
  let settled = false;
  done.then(() => { settled = true; });
  await flush();
  assert.equal(settled, false);
  execute.resolve({ ok: true, content: "late" });
  assert.equal((await done).stopReason, "cancelled");
  assert.equal(h.sent.some(message => message.type === "toolResult"), false);
});

for (const boundary of ["pluginAgent.begin", "settings.get", "launch", "pluginAgent.check", "pluginAgent.execute", "auth"]) test(`host replacement during ${boundary} cannot deliver results or dispatch more work`, async () => {
  const entered = deferred();
  const pending = deferred();
  const callback = () => { entered.resolve(); return pending.promise; };
  const options = boundary === "launch" ? { launch: callback } : boundary === "auth" ? { auth: callback, mutateLaunch: launch => { launch.sidecarParams.provider.authKind = "oauth"; } } : { calls: { [boundary]: callback } };
  const h = harness(options);
  const done = h.run({ tools: ["Read"] });
  if (boundary === "pluginAgent.execute" || boundary === "auth") {
    await h.started;
    h.emit(boundary === "auth" ? { type: "auth", id: "auth-1" } : { type: "tool", id: "tool-1", name: "Read", args: {} });
  }
  await entered.promise;
  h.replaceHost();
  pending.resolve(boundary === "pluginAgent.begin" ? { leaseId: "lease-1", tools: [] } : boundary === "launch" ? h.launch : { ok: true, apiKey: "new-private-token" });
  const result = await done;
  assert.equal(result.error.code, "HOST_UNAVAILABLE");
  assert.equal(h.sent.some(message => message.type === "authResult" || message.type === "toolResult"), false);
  assert.equal(h.events.length, 0);
  assert.equal(h.calls.at(-1).method, "pluginAgent.end");
});

test("OAuth requests are bound to the selected provider and credentials/error diagnostics are filtered", async () => {
  const h = harness({ mutateLaunch: launch => { launch.sidecarParams.provider.authKind = "oauth"; } });
  const done = h.run();
  await h.started;
  h.emit({ type: "auth", id: "auth-1", providerId: "arbitrary-provider" });
  await flush();
  assert.equal(h.calls.find(call => call.method === "auth").params, "provider");
  assert.deepEqual(h.sent.at(-1), { type: "authResult", id: "auth-1", auth: { apiKey: "oauth-access-token" } });
  h.emit({ type: "event", event: { type: "text", text: "private-api-token oauth-access-token Bearer private-header" } });
  h.emit({ type: "result", result: completed({ text: "private-api-token", stopReason: "failed", error: { code: "raw-private-token", message: "raw-private-token", stage: "model", retryable: true } }) });
  const result = await done;
  assert.equal(result.text, "[redacted]");
  assert.deepEqual(result.error, { code: "RUN_FAILED", stage: "model", retryable: true });
  assert.equal(h.events[0].text, "[redacted] [redacted] [redacted]");
});

test("revocation before event delivery closes the run without an event", async () => {
  const h = harness();
  const done = h.run();
  await h.started;
  h.revoke();
  h.emit({ type: "event", event: { type: "text", text: "late" } });
  assert.equal((await done).stopReason, "denied");
  assert.deepEqual(h.events, []);
  assert.equal(h.closed(), 1);
});

test("child cannot request undeclared tools or replay request IDs", async () => {
  for (const replay of [false, true]) {
    const h = harness();
    const done = h.run({ tools: ["Read"] });
    await h.started;
    h.emit({ type: "tool", id: "tool-1", name: replay ? "Read" : "Bash", args: {} });
    if (replay) { await flush(); h.emit({ type: "tool", id: "tool-1", name: "Read", args: {} }); }
    const result = await done;
    assert.equal(result.error.code, replay ? "RUN_PROTOCOL_ERROR" : "PERMISSION_DENIED");
    assert.equal(h.calls.filter(call => call.method === "pluginAgent.execute").length, replay ? 1 : 0);
  }
});

test("bounded child queue, malformed results and transport failure are sanitized terminal failures", async () => {
  for (const mode of ["queue", "result", "transport"]) {
    const h = harness();
    const done = h.run();
    await h.started;
    if (mode === "queue") for (let i = 0; i < 65; i += 1) h.emit({ type: "event", event: { type: "text", text: "x" } });
    else if (mode === "result") h.emit({ type: "result", result: completed({ usage: { inputTokens: -1, outputTokens: 0, incomplete: false } }) });
    else h.error("RUN_PROCESS_FAILED");
    assert.equal((await done).stopReason, "failed");
    assert.equal(h.closed(), 1);
    assert.equal(h.calls.at(-1).method, "pluginAgent.end");
  }
});

test("timeout closes resources even while begin never settles", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const h = harness({ calls: { "pluginAgent.begin": () => new Promise(() => {}) } });
  const done = h.run({ timeoutMs: 20 });
  t.mock.timers.tick(20);
  assert.equal((await done).stopReason, "timeout");
  assert.equal(h.sent.length, 0);
});

test("lease cleanup failure and host replacement during end cannot report completed", async () => {
  for (const replaced of [false, true]) {
    const ended = deferred();
    const entered = deferred();
    const h = harness({ calls: { "pluginAgent.end": () => { entered.resolve(); return ended.promise; } } });
    const done = h.run();
    await h.started;
    h.emit({ type: "result", result: completed() });
    await entered.promise;
    if (replaced) { h.replaceHost(); ended.resolve({ ok: true }); } else ended.reject(new Error("private cleanup error"));
    const result = await done;
    assert.equal(result.stopReason, "failed");
    assert.equal(result.error.stage, "finalize");
    assert.equal(result.error.code, replaced ? "HOST_UNAVAILABLE" : "RUN_FAILED");
  }
});

test("cancellation preserves partial output, observed counters and tagged pending sends", async () => {
  const h = harness();
  const done = h.run({ tools: ["Read"] });
  await h.started;
  h.control({ action: "send", messages: [{ id: "pending-1", role: "user", content: "Follow up" }] });
  h.emit({ type: "event", event: { type: "text", text: "partial" } });
  h.emit({ type: "event", event: { type: "turn", turn: 2 } });
  h.emit({ type: "tool", id: "read-1", name: "Read", args: {} });
  await flush();
  h.controller.abort();
  const result = await done;
  assert.equal(result.text, "partial");
  assert.equal(result.turns, 2);
  assert.equal(result.toolCalls, 1);
  assert.equal(result.usage.incomplete, true);
  assert.deepEqual(result.undeliveredMessageIds, ["pending-1"]);
});

test("setup watchdog notices host replacement even when begin never responds", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const h = harness({ calls: { "pluginAgent.begin": () => new Promise(() => {}) } });
  const done = h.run();
  h.replaceHost();
  t.mock.timers.tick(1000);
  assert.equal((await done).error.code, "HOST_UNAVAILABLE");
});

test("native execution settlement cannot be replaced by a cleanup deadline", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const entered = deferred();
  const execute = deferred();
  const h = harness({ calls: { "pluginAgent.execute": () => { entered.resolve(); return execute.promise; } } });
  const done = h.run({ tools: ["Read"] });
  await h.started;
  h.emit({ type: "tool", id: "read-1", name: "Read", args: {} });
  await entered.promise;
  h.controller.abort();
  let settled = false;
  done.then(() => { settled = true; });
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(settled, false);
  execute.reject(new Error("native execution cancelled"));
  assert.equal((await done).stopReason, "cancelled");
  assert.equal(h.closed(), 1);
});

for (const rpcError of [
  { code: 1003, errorCode: "PLUGIN_AGENT_DENIED" },
  { code: 1003, data: { errorCode: "PLUGIN_AGENT_DENIED" } },
]) test("Rust JSON-RPC denial remains denied despite its numeric code: " + JSON.stringify(rpcError), async () => {
  const h = harness({ calls: { "pluginAgent.begin": () => { throw Object.assign(new Error("private diagnostics"), rpcError); } } });
  const result = await h.run();
  assert.equal(result.stopReason, "denied");
  assert.deepEqual(result.error, { code: "PERMISSION_DENIED", stage: "setup", retryable: false });
  assert.equal(JSON.stringify(result).includes("private diagnostics"), false);
});

test("fixed runtime diagnostic codes and bounded native tool context survive projection", async () => {
  const h = harness();
  const done = h.run();
  await h.started;
  h.emit({ type: "result", result: completed({ stopReason: "failed", error: { code: "TOOL_ARGUMENT_INVALID", stage: "validation", retryable: false, toolName: "Read", turn: 1, message: "private diagnostics" } }) });
  assert.deepEqual((await done).error, { code: "TOOL_ARGUMENT_INVALID", stage: "validation", retryable: false, toolName: "Read", turn: 1 });
});

test("streaming redaction holds credential prefixes across API-key and header delta boundaries", async t => {
  const h = harness();
  t.after(() => h.controller.abort());
  const done = h.run();
  await h.started;
  const chunks = ["before private-", "api-token / Bea", "rer private-", "header after"];
  for (const text of chunks) h.emit({ type: "event", event: { type: "text", text } });
  await flush();
  assert.equal(h.events.filter(event => event.type === "text").map(event => event.text).join(""), "before [redacted] / [redacted] after");
  h.emit({ type: "result", result: completed({ text: chunks.join("") }) });
  assert.equal((await done).text, "before [redacted] / [redacted] after");
});

test("a harmless retained prefix flushes on normal completion and survives cancellation", async () => {
  for (const cancel of [false, true]) {
    const h = harness();
    const done = h.run();
    await h.started;
    h.emit({ type: "event", event: { type: "text", text: "a cap" } });
    await flush();
    if (cancel) h.controller.abort();
    else h.emit({ type: "result", result: completed({ text: "a cap" }) });
    assert.equal((await done).text, "a cap");
    if (!cancel) assert.equal(h.events.filter(event => event.type === "text").map(event => event.text).join(""), "a cap");
  }
});

for (const state of ["completed", "failed", "max_turns", "max_tokens", "cancelled", "denied", "timeout"]) {
  test(`runtime terminal state ${state} is advisory until the actual result`, async t => {
    const h = harness();
    t.after(() => h.controller.abort());
    const done = h.run();
    let settled = false;
    done.then(() => { settled = true; });
    await h.started;
    await h.emit({ type: "event", event: { type: "state", state } });
    await flush();
    assert.equal(settled, false);
    assert.deepEqual(h.events, []);
    h.emit({ type: "result", result: completed({ stopReason: state, ...(state === "failed" ? { error: { code: "INVALID_SETUP", stage: "setup", retryable: false } } : {}) }) });
    const result = await done;
    assert.equal(result.stopReason, state);
    if (state === "failed") assert.equal(result.error.code, "INVALID_SETUP");
    assert.equal(h.closed(), 1);
    assert.equal(h.calls.at(-1).method, "pluginAgent.end");
  });
}

test("service accepts the public timeout maximum and rejects larger values before lease admission", async t => {
  for (const timeoutMs of [300_000, 300_001, 2_147_483_647]) {
    const h = harness();
    t.after(() => h.controller.abort());
    const done = h.run({ timeoutMs });
    if (timeoutMs === 300_000) {
      await h.started;
      assert.equal(h.calls[0].params.timeoutMs, timeoutMs);
      h.emit({ type: "result", result: completed() });
      assert.equal((await done).stopReason, "completed");
    } else {
      const result = await done;
      assert.equal(result.error.code, "INVALID_ARGUMENT");
      assert.deepEqual(h.calls, []);
    }
  }
});
