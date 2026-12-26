import { normalizeContext } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import type { UiMessage } from "@asterdesk/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";

it("restores identical provider requests from old and compact image display text", async () => {
  const provider: RuntimeProviderConfig = {
    id: "fixture", name: "Fixture", modelId: "fixture-model", apiKey: "fixture",
    baseUrl: "https://fixture.invalid/v1", supportsReasoning: false,
    supportedThinkingLevels: ["off"],
    modelConfig: { source: "generic", name: "Fixture", baseUrl: "https://fixture.invalid/v1", reasoning: false,
      input: ["text", "image"], contextWindow: 256_000, maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
  };
  const result = { content: [
    { type: "text", text: "Screenshot" },
    { type: "image", mimeType: "image/png", data: "YWJj".repeat(100_000) },
  ] };
  const requests: unknown[] = [];
  for (const content of [JSON.stringify(result), "Screenshot\n[image: image/png]"]) {
    const history: UiMessage[] = [
      { id: "u", role: "user", content: "Inspect image", createdAt: "2026-11-18T00:00:00Z" },
      { id: "a", role: "assistant", content: "Inspecting.", createdAt: "2026-11-18T00:00:00Z", status: "complete" },
      { id: "t", role: "tool", content, toolResult: result, toolCallId: "image-1",
        toolName: "ViewImage", toolStatus: "success", createdAt: "2026-11-18T00:00:01Z" },
    ];
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "image-cache-fixture", mode: "agent", provider, history,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off", onEvent: vi.fn(),
    });
    try {
      const agent = (runtime as unknown as { agent: Agent }).agent;
      expect(agent.state.messages.find(m => m.role === "toolResult")?.content).toContainEqual(result.content[1]);
      const stream = await agent.streamFunction(agent.state.model, normalizeContext({
        systemPrompt: agent.state.systemPrompt, messages: agent.state.messages as never,
        tools: agent.state.tools,
      }), { fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(JSON.parse(String(init?.body)));
        return new Response("fixture captured request", { status: 400 });
      } });
      await stream.result();
    } finally { await runtime.dispose(); }
  }
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
  expect(JSON.stringify(requests[0])).toContain(result.content[1].data);
});
