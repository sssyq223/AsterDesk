import { describe, expect, it } from "vitest";
import { genericModelConfig, modelConfigWithBinding } from "./model-capabilities.js";
import { buildProviderModel, createProviderModels, type RuntimeProviderConfig } from "./provider-binding.js";

function pluginProvider(apiStyle: string, override?: boolean): RuntimeProviderConfig {
  const modelId = "demo-large";
  const modelConfig = modelConfigWithBinding(genericModelConfig(modelId), {
    contextWindow: 128_000,
    maxTokens: 8192,
    thinkingLevels: ["off", "high"],
    supportsReasoningEffort: override,
    allowEmptyThinkingSignature: override,
  });
  return {
    id: "plugin:demo.provider:demo", name: "Demo", apiStyle, modelId, modelConfig,
    baseUrl: "https://gateway.invalid/v1", apiKey: "fixture",
    supportsReasoning: modelConfig.reasoning,
    supportedThinkingLevels: [...(modelConfig.supportedThinkingLevels ?? [])],
  };
}

describe("plugin model binding adapter overrides", () => {
  it.each([undefined, true, false])("honors reasoning effort %s on Chat Completions", async override => {
    const provider = pluginProvider("chat_completions", override);
    const model = buildProviderModel(provider);
    expect(model.compat).not.toHaveProperty("allowEmptySignature");
    const requests: Record<string, unknown>[] = [];
    const result = await createProviderModels(provider, model).streamSimple(model, {
      messages: [{ role: "user", content: "Hello", timestamp: 1 }],
    }, {
      reasoning: "high",
      fetch: async (input, init) => {
        requests.push(await new Request(input, init).json() as Record<string, unknown>);
        const chunk = { choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    }).result();
    expect(result.stopReason).toBe("stop");
    expect(requests[0].reasoning_effort).toBe(override === false ? undefined : "high");
  });

  it.each([undefined, false, true])("replays unsigned Anthropic thinking only on opt-in (%s)", async override => {
    const provider = pluginProvider("anthropic_messages", override);
    const model = buildProviderModel(provider);
    expect(model.compat ?? {}).not.toHaveProperty("supportsReasoningEffort");
    const requests: unknown[] = [];
    await createProviderModels(provider, model).streamSimple(model, {
      messages: [
        { role: "user", content: "First", timestamp: 1 },
        {
          role: "assistant", api: model.api, model: model.id, provider: model.provider,
          content: [
            { type: "thinking", thinking: "prior reasoning", thinkingSignature: "" },
            { type: "text", text: "Answer" },
          ],
          usage: {
            input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop", timestamp: 2,
        },
        { role: "user", content: "Next", timestamp: 3 },
      ],
    }, {
      reasoning: "high",
      fetch: async (input, init) => {
        requests.push(await new Request(input, init).json());
        return new Response("", { headers: { "content-type": "text/event-stream" } });
      },
    }).result();
    expect(requests[0]).toMatchObject({ messages: expect.arrayContaining([{
      role: "assistant",
      content: [
        override ? { type: "thinking", thinking: "prior reasoning", signature: "" }
          : { type: "text", text: "prior reasoning" },
        { type: "text", text: "Answer" },
      ],
    }]) });
  });

  it("does not send either adapter override to Responses", () => {
    const model = buildProviderModel(pluginProvider("responses", true));
    expect(model.compat).not.toHaveProperty("supportsReasoningEffort");
    expect(model.compat).not.toHaveProperty("allowEmptySignature");
    expect(model).not.toHaveProperty("supportsReasoningEffort");
    expect(model).not.toHaveProperty("allowEmptyThinkingSignature");
  });
});
