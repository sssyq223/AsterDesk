// Explicitly authorized synthetic compatibility checks; no live profile writes.
// Resolved credentials arrive on stdin and remain in memory. No response text,
// request bodies, endpoint URLs, keys or headers are printed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { buildProviderModel, createProviderModels } from "../packages/agent-runtime/dist/provider-binding.js";
import { applyNodeNetworkProxy } from "../packages/agent-runtime/dist/node-proxy.js";
import { withProviderHeaders } from "../packages/agent-runtime/dist/provider-headers.js";
import { RequestPrefixDiagnostics } from "../packages/agent-runtime/dist/request-prefix-diagnostics.js";

assert.ok(process.argv.includes("--live"), "Pass --live for bounded paid compatibility checks.");
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const { provider, networkProxy, systemProxyUrl } = JSON.parse(raw);
raw = "";
assert.equal(provider.authKind, "api_key_and_base_url");
assert.ok(provider.apiKey && provider.baseUrl && provider.modelId);
const origin = new URL(provider.baseUrl).origin;
if (networkProxy?.mode === "system") {
  const proxy = new URL(systemProxyUrl);
  assert.ok(["http:", "https:"].includes(proxy.protocol));
  const route = `${proxy.protocol === "https:" ? "HTTPS" : "PROXY"} ${proxy.host}`;
  applyNodeNetworkProxy(networkProxy, process.env, async () => route);
} else if (networkProxy) applyNodeNetworkProxy(networkProxy);
const transport = globalThis.fetch;
const lifetime = AbortSignal.timeout(240_000);
let requests = 0;
const tool = name => ({ name, description: "Synthetic no-op compatibility fixture.", parameters: { type: "object", properties: {}, additionalProperties: false } });
const alpha = tool("fixture_alpha"), beta = tool("fixture_beta");
const system = { role: "system", content: "Synthetic cache compatibility test. Follow the latest instruction and reply briefly.",
  sections: { fixture: "Baseline instruction." }, toolsAdded: [alpha], timestamp: 1 };
const results = [];
try {
  for (const apiStyle of ["responses", "chat_completions"]) {
    let baselineOk = false;
    const sessionId = `cache-compat-${randomUUID()}`;
    for (const variant of ["baseline", "dynamic-system", "native-tools", "affinity"]) {
      if (apiStyle === "chat_completions" && ["dynamic-system", "native-tools"].includes(variant)) continue;
      if (variant !== "baseline" && !baselineOk) {
        results.push({ apiStyle, variant, skipped: "baseline-unavailable" });
        continue;
      }
      lifetime.throwIfAborted();
      const resolved = { ...provider, apiStyle };
      let model = buildProviderModel(resolved);
      model = { ...model, compat: { ...model.compat,
        ...(variant === "dynamic-system" || variant === "native-tools" ? { supportsMidConvoSystemMessages: true } : {}),
        ...(variant === "native-tools" ? { supportsAdditionalTools: true } : {}),
        ...(variant === "affinity" && apiStyle === "chat_completions"
          ? { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai-nosession" } : {}),
      } };
      const models = createProviderModels(resolved, model);
      const messages = [system,
        { role: "user", content: "Prepare the compatibility fixture.", timestamp: 2 },
        { role: "assistant", content: [{ type: "text", text: "Ready." }], api: model.api, provider: model.provider, model: model.id,
          timestamp: 3, stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } },
        { role: "system", content: "", sections: { fixture: "Updated instruction: reply OK." },
          toolsAdded: [beta], timestamp: 4 },
        { role: "user", content: variant === "native-tools" ? "Call fixture_beta exactly once with empty arguments." : "Reply OK.", timestamp: 5 },
      ];
      let status, wireShape, request;
      const diagnostics = new RequestPrefixDiagnostics(line => process.stdout.write(line));
      const options = withProviderHeaders({
        apiKey: provider.apiKey, sessionId, maxTokens: 64, maxRetries: 0, disableContinuation: true,
        signal: AbortSignal.any([lifetime, AbortSignal.timeout(40_000)]),
        ...(variant === "affinity" && apiStyle === "responses" ? { headers: { "x-session-affinity": sessionId } } : {}),
        onPayload: payload => {
          if (variant === "native-tools") return { ...payload, tool_choice: { type: "function", name: beta.name } };
          if (variant === "affinity" && apiStyle === "chat_completions" && !payload.prompt_cache_key) {
            return { ...payload, prompt_cache_key: sessionId };
          }
        },
        fetch: async (url, init) => {
          assert.equal(new URL(String(url)).origin, origin);
          assert.ok(++requests <= 6, "Compatibility request budget exhausted");
          const body = JSON.parse(init.body);
          const items = body.input ?? body.messages ?? [];
          const headers = new Headers(init.headers);
          wireShape = {
            topLevelTools: body.tools?.length ?? 0,
            additionalToolItems: items.filter(item => item.type === "additional_tools").length,
            systemMessages: items.filter(item => item.role === "system" || item.role === "developer").length,
            cacheKeyPresent: typeof body.prompt_cache_key === "string",
            affinityHeaderPresent: headers.has("x-session-affinity"),
            unsupportedSessionHeaderPresent: headers.has("session_id"),
          };
          request = diagnostics.request(init.body, [model.provider, model.api, model.id, model.baseUrl], { mode: "agent", activeTools: 1, generation: 0 });
          const response = await transport(url, init);
          status = response.status;
          diagnostics.response(request, status);
          return response;
        },
      }, provider.headers);
      try {
        const reply = await models.completeSimple(model, { messages }, options);
        if (request !== undefined) diagnostics.usage(request, reply.usage, reply.stopReason);
        const ok = reply.stopReason !== "error" && reply.stopReason !== "aborted";
        if (variant === "baseline") baselineOk = ok;
        results.push({ apiStyle, variant, status, ok, wireShape,
          expectedToolCalled: variant === "native-tools" ? reply.content.some(block => block.type === "toolCall" && block.name === beta.name) : undefined });
      } catch {
        results.push({ apiStyle, variant, status, ok: false, wireShape });
      } finally { diagnostics.dispose(); }
    }
  }
  console.log(JSON.stringify({ result: "completed", model: provider.modelId, requests, results }));
} catch {
  console.log(JSON.stringify({ result: "failed", requests, results }));
  process.exitCode = 1;
} finally {
  globalThis.fetch = transport;
  if (networkProxy) applyNodeNetworkProxy({ mode: "direct" });
}
