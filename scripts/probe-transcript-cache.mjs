// Authorized synthetic A/B only. Credentials arrive on stdin; no profile writes.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { genericModelConfig } from "../packages/agent-runtime/dist/model-capabilities.js";
import { applyNodeNetworkProxy } from "../packages/agent-runtime/dist/node-proxy.js";
import { RequestPrefixDiagnostics } from "../packages/agent-runtime/dist/request-prefix-diagnostics.js";
import { getCurrentSystemMessage } from "../packages/agent-runtime/node_modules/@earendil-works/pi-ai/dist/index.js";

assert.ok(process.argv.includes("--live"), "Pass --live for bounded paid synthetic requests.");
let raw = "";
for await (const chunk of process.stdin) raw += chunk;
const { provider, networkProxy, systemProxyUrl } = JSON.parse(raw);
raw = "";
assert.equal(provider.authKind, "api_key_and_base_url");
assert.equal(provider.apiStyle, "responses");
assert.ok(provider.apiKey && provider.baseUrl && provider.modelId);
const origin = new URL(provider.baseUrl).origin;
if (networkProxy?.mode === "system") {
  const proxy = new URL(systemProxyUrl);
  assert.ok(["http:", "https:"].includes(proxy.protocol));
  applyNodeNetworkProxy(networkProxy, process.env, async () => `${proxy.protocol === "https:" ? "HTTPS" : "PROXY"} ${proxy.host}`);
} else if (networkProxy) applyNodeNetworkProxy(networkProxy);
const transport = globalThis.fetch;
const lifetime = new AbortController();
let requests = 0, runtime;
const deadline = setTimeout(() => { lifetime.abort(); void runtime?.abort(); }, 240_000);
const results = [];
try {
  for (const variant of ["folded", "chronological"]) {
    let armRequests = 0, executions = 0, failed = false;
    const usage = [], comparisons = [];
    const diagnostics = new RequestPrefixDiagnostics(line => {
      const record = JSON.parse(line.slice(line.indexOf("{")));
      if (record.kind === "request") comparisons.push(record);
    });
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(String(url)).origin, origin);
      assert.ok(++requests <= 8 && ++armRequests <= 4, "Synthetic request budget exhausted");
      lifetime.signal.throwIfAborted();
      const body = JSON.parse(init.body);
      body.max_output_tokens = 96;
      body.tool_choice = armRequests <= 2
        ? { type: "function", name: armRequests === 1 ? "ToolSearch" : "plugin_fixture_inspect" } : "none";
      const serialized = JSON.stringify(body);
      diagnostics.request(serialized, [variant], { mode: "agent", activeTools: armRequests > 1 ? 1 : 0, generation: 0 });
      return transport(url, { ...init, body: serialized,
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(40_000), ...(init.signal ? [init.signal] : [])]) });
    };
    runtime = new DesktopAgentRuntime({
      provider: { ...provider, modelConfig: { ...(provider.modelConfig ?? genericModelConfig(provider.modelId, provider.baseUrl)),
        compat: { ...provider.modelConfig?.compat, supportsMidConvoSystemMessages: true, supportsAdditionalTools: true } } },
      sessionId: `transcript-probe-${randomUUID()}`, mode: "agent", thinkingLevel: "off",
      allowSubagents: false, taskProgressEnabled: false, compactionSettings: { enabled: false },
      systemPrompt: `Synthetic isolated experiment ${randomUUID()}. Use only fixture tools and reply OK.\n` +
        Array.from({ length: 240 }, (_, i) => `Fixture rule ${i}: preserve evidence ordering, use synthetic data only, keep the final answer brief.`).join("\n"),
      pluginTools: [{ name: "plugin_fixture_inspect", description: "Synthetic no-op. Return fixture evidence.",
        parameters: { type: "object", properties: {}, additionalProperties: false } }],
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      host: { async call(method, params) {
        if (method === "memory.settings.get") return { active: false };
        if (method === "project.instructions.resolve") return { entries: [] };
        if (method === "tools.execute") {
          assert.equal(params.toolName, "plugin_fixture_inspect");
          executions++;
          return { ok: true, content: "Synthetic fixture inspected. OK." };
        }
        assert.equal(method, "tools.abort");
        return {};
      } },
      onEvent: ({ event }) => {
        if (event.type === "error") failed = true;
        if (event.type === "message_end" && event.message.role === "assistant" && event.message.usage) {
          const value = event.message.usage;
          usage.push({ input: value.inputTokens, cacheRead: value.cacheReadTokens ?? 0,
            cacheWrite: value.cacheWriteTokens ?? 0, output: value.outputTokens });
        }
      },
    });
    // Probe-only comparator: reproduce the previous rebuild's aggregate
    // projection using the SAME current prompt text, tools and real runtime.
    if (variant === "folded") {
      const rebuild = runtime.rebuiltAgentContext.bind(runtime);
      runtime.rebuiltAgentContext = (...args) => {
        const context = rebuild(...args);
        const current = getCurrentSystemMessage(context.messages);
        context.messages = [...(current ? [current] : []), ...context.messages.filter(message => message.role !== "system")];
        runtime.agent.state.messages = context.messages;
        return context;
      };
    }
    try {
      await runtime.prompt("Call ToolSearch with query plugin_fixture_inspect. Then call plugin_fixture_inspect with {} exactly once. Finally reply OK.");
      await runtime.prompt("Reply OK without calling any tools.");
      assert.ok(!failed && armRequests === 4 && executions === 1 && usage.length === 4);
      const rows = comparisons.map((record, index) => ({ request: index + 1,
        messages: record.messageCount, comparison: record.comparison, usage: usage[index] }));
      results.push({ variant, executions, rows });
      console.log(JSON.stringify({ variant, executions, rows }));
    } finally {
      await runtime.dispose(); runtime = undefined; diagnostics.dispose();
    }
  }
  console.log(JSON.stringify({ result: "completed", requests, results }));
} catch {
  console.log(JSON.stringify({ result: "failed", requests, results }));
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  await runtime?.dispose();
  globalThis.fetch = transport;
  if (networkProxy) applyNodeNetworkProxy({ mode: "direct" });
}
