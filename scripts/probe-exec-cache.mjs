#!/usr/bin/env node
// Explicit opt-in only. Read resolved provider/proxy configuration from stdin;
// never persist credentials, prompt bodies, response text, or HTTP headers.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { applyNodeNetworkProxy } from "../packages/agent-runtime/dist/node-proxy.js";
import { reduceRequestContext } from "../packages/agent-runtime/dist/request-context-reduction.js";

assert.ok(process.argv.includes("--live"), "Pass --live to authorize paid synthetic requests.");
let configuration = "";
for await (const chunk of process.stdin) configuration += chunk;
const { provider, networkProxy, systemProxyUrl } = JSON.parse(configuration);
configuration = "";
assert.equal(provider.authKind, "api_key_and_base_url");
assert.ok(provider.apiKey && provider.baseUrl && provider.modelId);
if (networkProxy?.mode === "system") {
  assert.ok(systemProxyUrl, "Resolve the system route before running the probe");
  const proxy = new URL(systemProxyUrl);
  assert.ok(["http:", "https:"].includes(proxy.protocol), "Expected an HTTP(S) system proxy URL");
  const route = proxy.origin === endpointOrigin(provider.baseUrl) ? "DIRECT" : `${proxy.protocol === "https:" ? "HTTPS" : "PROXY"} ${proxy.host}`;
  applyNodeNetworkProxy(networkProxy, process.env, async () => route);
} else if (networkProxy) applyNodeNetworkProxy(networkProxy);
const transport = globalThis.fetch;
const endpoint = new URL(provider.baseUrl);
function endpointOrigin(url) { return new URL(url).origin; }
const hash = (value) => createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex").slice(0, 16);
const requests = [];
const usage = [];
const pressured = process.argv.includes("--pressure");
const legacy = process.argv.includes("--legacy-reduction");
assert.ok(!legacy || pressured, "Legacy reduction is only an isolated pressure comparator");
const experiment = randomUUID();
const history = [];
if (pressured) {
  // Deliberately seed a synthetic usage ledger to reach the production
  // reduction boundary without paying for an 80K-token diagnostic prompt.
  const common = { createdAt: new Date(1).toISOString(), status: "complete", providerId: provider.id, modelId: provider.modelId };
  history.push({ ...common, id: "user", role: "user", content: "Inspect synthetic fixtures." });
  for (let index = 0; index < 3; index++) {
    const id = `seed_${index}`;
    history.push({ ...common, id: `assistant_${index}`, role: "assistant", content: "", usage: { inputTokens: 80_000, outputTokens: 1, totalTokens: 80_001 } });
    history.push({ ...common, id, role: "tool", content: "", toolCallId: id, toolName: "exec", toolArgs: { code: 'text(await tools.Read({path:"cache-probe.txt",offset:0,limit:1}));' }, toolStatus: "success", toolResult: { content: [{ type: "text", text: `Synthetic fixture ${index}: ` + "evidence ".repeat(500) }] } });
  }
  history.push({ ...common, id: "tail", role: "user", content: Array.from({ length: 160 }, (_, i) => `Evidence ${i}: fixed synthetic record for prefix preservation, no external data.`).join("\n") });
}
let nativeReads = 0;
let failed = false;
let runtime;
const lifetime = new AbortController();
const deadline = setTimeout(() => { lifetime.abort(); void runtime?.abort(); }, 180_000);
globalThis.fetch = async (input, init) => {
  assert.equal(new URL(String(input)).origin, endpoint.origin, "Unexpected provider origin");
  assert.ok(requests.length < 12, "Synthetic request budget exhausted");
  const body = JSON.parse(init.body);
  // This is a probe bound, not a product default.
  if (provider.apiStyle === "responses") body.max_output_tokens = 384;
  else body.max_tokens = 384;
  const messages = body.input ?? body.messages;
  const previous = requests.at(-1)?.messages ?? [];
  let shared = 0;
  while (shared < Math.min(previous.length, messages.length) && hash(previous[shared]) === hash(messages[shared])) shared++;
  const entry = {
    messages,
    diagnostic: {
      request: requests.length + 1,
      path: new URL(String(input)).pathname,
      systemHash: hash(body.instructions ?? messages.filter(m => m.role === "system" || m.role === "developer")),
      toolsHash: hash(body.tools),
      messageCount: messages.length,
      sharedMessages: shared,
      previousMessages: previous.length,
      inputChars: JSON.stringify(messages).length,
      cacheKeyPresent: typeof body.prompt_cache_key === "string",
    },
  };
  requests.push(entry);
  console.log(JSON.stringify(entry.diagnostic));
  let response;
  try {
    response = await transport(input, { ...init, body: JSON.stringify(body), signal: AbortSignal.any([lifetime.signal, ...(init.signal ? [init.signal] : []), AbortSignal.timeout(45_000)]) });
  } catch (error) {
    const code = error?.cause?.code;
    console.log(JSON.stringify({ networkError: typeof code === "string" && /^[A-Z_0-9]+$/.test(code) ? code : "transport" }));
    throw new Error("Synthetic probe transport failed");
  }
  console.log(JSON.stringify({ request: requests.length, httpStatus: response.status }));
  // Let the adapter classify HTTP failures; throwing here would turn a 4xx
  // response into a transport failure and trigger misleading network retries.
  if (!response.ok) {
    const body = await response.clone().text();
    let code;
    try { code = JSON.parse(body)?.error?.code; } catch { /* An HTTP error need not contain JSON. */ }
    console.log(JSON.stringify({ failure: { code: typeof code === "string" && /^[a-z_0-9-]{1,64}$/i.test(code) ? code : undefined, html: /^\s*</.test(body), modelMentioned: /model/i.test(body), endpointMentioned: /route|endpoint|path|url/i.test(body), notFound: /not found/i.test(body) } }));
  }
  return response;
};
const host = {
  async call(method, params) {
    if (method === "tools.exec.begin") return { scope: "synthetic-probe" };
    if (method === "memory.settings.get") return { active: false };
    if (method === "project.instructions.resolve") return { entries: [] };
    if (method === "tools.execute") {
      assert.equal(params.toolName, "Read", "Only synthetic reads are allowed");
      assert.equal(params.args.path, "cache-probe.txt");
      nativeReads++;
      return { ok: true, content: { content: "[cache-probe.txt#ABCD]\n1:synthetic fixture; answer=OK", tag: "ABCD", totalLines: 1 } };
    }
    assert.ok(["tools.exec.end", "tools.abort"].includes(method), `Unexpected Host RPC: ${method}`);
    return {};
  },
};
try {
  runtime = new DesktopAgentRuntime({
    host, sessionId: `exec-cache-probe-${randomUUID()}`, mode: "agent", thinkingLevel: "off",
    allowSubagents: false, taskProgressEnabled: false, provider, history,
    systemPrompt: `Synthetic cache diagnostic ${experiment}. Perform exactly the requested read and answer OK. ` +
      Array.from({ length: 240 }, (_, i) => `Fixture rule ${i}: use synthetic data, retain ordering, return a brief final answer.`).join("\n"),
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    onEvent({ event }) {
      if (event.type === "error") failed = true;
      if (event.type === "message_end" && event.message.role === "assistant" && event.message.usage) {
        if (event.message.status === "error" || event.message.status === "aborted") failed = true;
        const u = event.message.usage;
        const row = { input: u.inputTokens, output: u.outputTokens, cacheRead: u.cacheReadTokens ?? 0, cacheWrite: u.cacheWriteTokens ?? 0, totalTokens: u.totalTokens };
        usage.push(row);
        console.log(JSON.stringify({ response: usage.length, usage: row }));
      }
    },
  });
  // Diagnostic-only comparison against the unchanged stateless baseline.
  // Production/runtime tests enter through prompt() and never use this seam.
  if (legacy) runtime.requestContextReducer = { reduce: reduceRequestContext };
  for (let turn = 1; turn <= 3; turn++) {
    lifetime.signal.throwIfAborted();
    const responsesBefore = usage.length;
    await runtime.prompt(`Diagnostic round ${turn}. Call exec exactly once with code: text(await tools.Read({path:"cache-probe.txt",offset:0,limit:1})); Then answer OK. Do not call any other tool.`);
    assert.ok(!failed && usage.length >= responsesBefore + 2, "Expected successful tool selection and final response usage");
  }
  assert.equal(nativeReads, 3, "Expected one actual exec read per user turn");
  const totals = usage.reduce((sum, row) => ({ input: sum.input + row.input, cacheRead: sum.cacheRead + row.cacheRead, cacheWrite: sum.cacheWrite + row.cacheWrite, output: sum.output + row.output }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  console.log(JSON.stringify({ result: "completed", mode: legacy ? "legacy" : "stable", syntheticPressure: pressured, model: provider.modelId, apiStyle: provider.apiStyle, nativeReads, requests: requests.length, totals }));
} catch (error) {
  // Provider error messages may contain body/headers. Emit no arbitrary error text.
  const name = ["Error", "TypeError", "AssertionError", "AbortError", "TimeoutError"].includes(error?.name) ? error.name : "Error";
  console.log(JSON.stringify({ result: "failed", errorType: name, requests: requests.length, nativeReads }));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await runtime?.dispose();
  globalThis.fetch = transport;
  if (networkProxy) applyNodeNetworkProxy({ mode: "direct" });
}
