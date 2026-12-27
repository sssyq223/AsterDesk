import { convertToLlm } from "./pi-runtime-messages.js";
import { type CompactionEntry } from "./pi-runtime-types.js";
import { describe, expect, it } from "vitest";
import { formatAssistantMessageTimestamp, stampAssistantUserMessagesForLlm, stampUserMessagesForLlm } from "./message-timestamps.js";
import { buildSessionContext } from "./session-context.js";

const timestamp = Date.parse("2026-12-14T00:01:02.345+08:00");
const stamp = "[Recorded at 2026-12-13T16:01:02.345Z]";

describe("personal assistant source time", () => {
  it("uses the UTC instant across a repeated local hour", () => {
    expect(formatAssistantMessageTimestamp(Date.parse("2026-11-01T01:30:00-04:00")))
      .toBe("[Recorded at 2026-11-01T05:30:00.000Z]");
    expect(formatAssistantMessageTimestamp(Date.parse("2026-11-01T01:30:00-05:00")))
      .toBe("[Recorded at 2026-11-01T06:30:00.000Z]");
  });

  it.each(["[2019-01-01 00:00]", "[Recorded at 2022-02-01T00:00:00.000Z]", stamp])(
    "preserves a typed prefix as user text: %s", (prefix) => {
      const message = { role: "user", content: prefix + "\ntomorrow", timestamp };
      const first = stampAssistantUserMessagesForLlm([message]);
      expect(first[0].content).toBe(stamp + "\n" + prefix + "\ntomorrow");
      expect(stampAssistantUserMessagesForLlm([message])).toEqual(first);
      expect(message.content).toBe(prefix + "\ntomorrow");
    },
  );

  it.each([undefined, 0, 42, NaN, Infinity, Number.MAX_VALUE])("keeps a missing or invalid time unknown (%s)", (value) => {
    const message = { role: "user", content: "[Recorded at 2022-01-01T00:00:00.000Z]", timestamp: value };
    expect(stampAssistantUserMessagesForLlm([message])[0].content).toBe("[Recorded time unknown]\n" + message.content);
    expect(stampUserMessagesForLlm([message])[0]).toBe(message);
  });

  it("keeps image content and non-user turns intact", () => {
    const image = { type: "image", data: "xyz", mimeType: "image/png" } as const;
    const text = { type: "text", text: "[2004-02-01 12:00]\nquoted" } as const;
    const messages = [
      { role: "user", content: [image, text], timestamp },
      { role: "user", content: [image], timestamp },
      { role: "assistant", content: [text], timestamp },
    ];
    const stamped = stampAssistantUserMessagesForLlm(messages);
    expect(stamped[0].content).toEqual([image, { ...text, text: stamp + "\n" + text.text }]);
    expect(stamped[1].content).toEqual([{ type: "text", text: stamp }, image]);
    expect(stamped[2]).toBe(messages[2]);
    expect(messages[0].content[1]).toBe(text);
    expect(stampUserMessagesForLlm(messages)[0]).toBe(messages[0]);
  });

  it("uses the original UTC instant for archived turns and leaves the summary unmarked", () => {
    const archived = { role: "user", content: "Plan for tomorrow", timestamp };
    const checkpoint: CompactionEntry = {
      type: "compaction", id: "checkpoint", parentId: null, timestamp: timestamp + 86400000,
      summary: "Draft only", tokensBefore: 450, retainedTail: [], seq: 1, fromHook: false,
      details: { retainedUserMessages: [archived] },
    };
    const context = buildSessionContext([checkpoint], undefined, formatAssistantMessageTimestamp);
    const messages = convertToLlm(stampAssistantUserMessagesForLlm(context.messages));
    expect(JSON.stringify(messages[0])).not.toContain("Recorded at");
    expect(JSON.stringify(messages[1])).toContain("[Archived user request 1 " + stamp + "]");
    expect(JSON.stringify(buildSessionContext([checkpoint]))).not.toContain("Recorded at");
  });
});
