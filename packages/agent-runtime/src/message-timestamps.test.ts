import { describe, expect, it, vi } from "vitest";
import { convertToLlm, createCompactionSummaryMessage } from "./pi-runtime-messages.js";
import { type Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import type { Message } from "@earendil-works/pi-ai";
import type { UiMessage } from "@asterdesk/shared";
import { formatMessageTimestamp, stampUserMessagesForLlm } from "./message-timestamps.js";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { retainedUserHistoryToMessages } from "./session-context.js";

const FIXED_STAMP = () => "[2026-12-04 20:15]";
const VALID_TS = Date.parse("2026-12-04T12:15:00.000Z");

describe("message timestamps for LLM projection", () => {
  it("formats real Unix ms timestamps and ignores invalid or synthetic ones", () => {
    expect(formatMessageTimestamp(VALID_TS)).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]$/);
    expect(formatMessageTimestamp(0)).toBeUndefined();
    expect(formatMessageTimestamp(1000)).toBeUndefined();
    expect(formatMessageTimestamp(Number.NaN)).toBeUndefined();
  });

  it("prefixes string user messages without mutating inputs or assistant messages", () => {
    const user: Message = { role: "user", content: "AsterDesk 最近在推什么？", timestamp: VALID_TS };
    const assistant = {
      role: "assistant",
      content: [{ type: "text", text: "目前在推进结构化记忆。" }],
      api: "openai-completions",
      provider: "openai",
      model: "gpt-test",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop",
      timestamp: VALID_TS + 1000,
    } as Message;
    const stamped = stampUserMessagesForLlm([user, assistant], FIXED_STAMP);
    expect(stamped[0]).toMatchObject({ role: "user", content: "[2026-12-04 20:15]\nAsterDesk 最近在推什么？" });
    expect(user.content).toBe("AsterDesk 最近在推什么？");
    expect(stamped[1]).toBe(assistant);
  });

  it("handles multimodal text+image arrays and image-only arrays immutably", () => {
    const withText: Message = {
      role: "user",
      content: [
        { type: "image", data: "abc", mimeType: "image/png" },
        { type: "text", text: "看下这个界面" },
      ],
      timestamp: VALID_TS,
    };
    const imageOnly: Message = {
      role: "user",
      content: [{ type: "image", data: "xyz", mimeType: "image/png" }],
      timestamp: VALID_TS,
    };
    const stamped = stampUserMessagesForLlm([withText, imageOnly], FIXED_STAMP);
    expect(stamped[0].content).toEqual([
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "[2026-12-04 20:15]\n看下这个界面" },
    ]);
    expect((withText.content as Array<{ text?: string }>)[1].text).toBe("看下这个界面");
    expect(stamped[1].content).toEqual([
      { type: "text", text: "[2026-12-04 20:15]" },
      { type: "image", data: "xyz", mimeType: "image/png" },
    ]);
  });

  it("is idempotent and keeps historical prefix byte-identical across repeated projections", () => {
    const original: Message = { role: "user", content: "先查一下进度", timestamp: VALID_TS };
    const first = stampUserMessagesForLlm([original], FIXED_STAMP);
    const second = stampUserMessagesForLlm(first, FIXED_STAMP);
    expect(second).toEqual(first);
    expect(second[0]).toBe(first[0]);
  });

  it("does not stamp synthetic compaction or archived-history messages when run before convertToLlm", () => {
    const olderTs = Date.parse("2026-12-03T15:40:00.000Z");
    const olderStamp = formatMessageTimestamp(olderTs)!;
    const summary = createCompactionSummaryMessage("Summary body", 1200, VALID_TS);
    const archived = retainedUserHistoryToMessages(
      [{ role: "user", content: "准备怎么解决后台点击抢鼠标的问题？", timestamp: olderTs }],
      VALID_TS,
    );
    const liveUser: AgentMessage = {
      role: "user",
      content: "刚才那个结论是什么时候聊的？",
      timestamp: VALID_TS,
    };

    const llmMessages = convertToLlm(
      stampUserMessagesForLlm([summary, ...archived, liveUser], FIXED_STAMP),
    );

    // Compaction summary keeps its own prefix without a misleading user timestamp.
    expect(llmMessages[0]).toMatchObject({ role: "user" });
    const summaryText = (llmMessages[0].content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
    expect(summaryText).not.toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/);

    // Archived user history carries each archived request's own original timestamp,
    // not the compaction timestamp on top of the wrapper.
    const archivedBlocks = llmMessages[1].content as Array<{ type: string; text?: string }>;
    expect(archivedBlocks[0]?.text).not.toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]/);
    expect(archivedBlocks[1]?.text).toBe(`[Archived user request 1 ${olderStamp}]\n`);

    // Real user turn receives its exact immutable timestamp.
    expect(llmMessages[2]).toMatchObject({
      role: "user",
      content: "[2026-12-04 20:15]\n刚才那个结论是什么时候聊的？",
    });
  });

  it("projects hydrated UiMessage history with immutable createdAt timestamps without mutating agent state", async () => {
    const provider: RuntimeProviderConfig = {
      id: "fixture",
      name: "Fixture",
      modelId: "fixture-model",
      apiKey: "fixture",
      baseUrl: "https://fixture.invalid/v1",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
      modelConfig: {
        source: "generic",
        name: "Fixture",
        baseUrl: "https://fixture.invalid/v1",
        reasoning: false,
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    };
    const createdAt = "2026-12-03T15:40:00.000Z";
    const expectedStamp = formatMessageTimestamp(Date.parse(createdAt))!;
    const history: UiMessage[] = [
      { id: "u1", role: "user", content: "准备怎么解决后台点击抢鼠标的问题？", createdAt },
      { id: "a1", role: "assistant", content: "分三步改。", createdAt: "2026-12-03T15:40:05.000Z", status: "complete" },
    ];
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
      sessionId: "hydrated-timestamp-fixture",
      mode: "agent",
      provider,
      history,
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      thinkingLevel: "off",
      onEvent: vi.fn(),
    });
    try {
      const agent = (runtime as unknown as {
        agent: Agent & { convertToLlm: (messages: AgentMessage[]) => Message[] | Promise<Message[]> };
      }).agent;
      expect(agent.state.messages.find(m => m.role === "user")).toMatchObject({
        role: "user",
        content: "准备怎么解决后台点击抢鼠标的问题？",
      });
      const projected = await agent.convertToLlm(agent.state.messages);
      expect(projected.find(m => m.role === "user")).toMatchObject({
        role: "user",
        content: `${expectedStamp}\n准备怎么解决后台点击抢鼠标的问题？`,
      });
      // Agent state remains unmutated after projection.
      expect(agent.state.messages.find(m => m.role === "user")).toMatchObject({
        role: "user",
        content: "准备怎么解决后台点击抢鼠标的问题？",
      });
    } finally {
      await runtime.dispose();
    }
  });
});
