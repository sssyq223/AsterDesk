import { describe, expect, it } from "vitest";
import { assistantContent, usageFromPi, usageToPi } from "./agent-messages.js";

describe("usageFromPi", () => {
  it("preserves explicit zero cache counters across serialization and restoration", () => {
    const usage = {
      input: 119_034, output: 436, cacheRead: 0, cacheWrite: 0,
      reasoning: 190, totalTokens: 119_470,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    const converted = usageFromPi(usage);
    expect(converted).toEqual({
      inputTokens: 119_034, outputTokens: 436, cacheReadTokens: 0,
      cacheWriteTokens: 0, reasoningTokens: 190, totalTokens: 119_470,
    });
    expect(usageToPi(JSON.parse(JSON.stringify(converted)))).toEqual(usage);
  });

  it("keeps cache reads and writes separate from uncached input", () => {
    expect(usageFromPi({
      input: 100, output: 20, cacheRead: 300, cacheWrite: 200, totalTokens: 620,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })).toEqual({
      inputTokens: 100, outputTokens: 20, cacheReadTokens: 300,
      cacheWriteTokens: 200, totalTokens: 620,
    });
  });

  it("does not invent usage for absent or empty provider accounting", () => {
    expect(usageFromPi(undefined)).toBeUndefined();
    expect(usageFromPi(null)).toBeUndefined();
    expect(usageFromPi({
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    })).toBeUndefined();
  });

  it("does not turn missing or invalid cache counters into known zeroes", () => {
    const usage = {
      input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    for (const invalid of [NaN, Infinity, -1]) {
      const converted = usageFromPi({ ...usage, cacheRead: invalid, cacheWrite: invalid });
      expect(converted?.cacheReadTokens).toBeUndefined();
      expect(converted?.cacheWriteTokens).toBeUndefined();
    }
    Reflect.deleteProperty(usage, "cacheRead");
    Reflect.deleteProperty(usage, "cacheWrite");
    const converted = usageFromPi(usage);
    expect(converted?.cacheReadTokens).toBeUndefined();
    expect(converted?.cacheWriteTokens).toBeUndefined();
  });
});

describe("assistantContent", () => {
  it("preserves boundaries between separate provider thinking blocks", () => {
    expect(
      assistantContent([
        {
          type: "thinking",
          thinking: "Refining wallpaper plugin API design",
        },
        {
          type: "thinking",
          thinking: "Planning plugin-host communication architecture",
        },
      ]),
    ).toEqual({
      text: "",
      thinking:
        "Refining wallpaper plugin API design\n\n" +
        "Planning plugin-host communication architecture",
      hasText: false,
      hasThinking: true,
    });
  });

  it("keeps one growing thinking block byte-for-byte", () => {
    expect(
      assistantContent([
        { type: "thinking", thinking: "Planning the next step" },
      ]).thinking,
    ).toBe("Planning the next step");
  });

  it("accepts OpenAI-compatible thinking text without adding blank sections", () => {
    expect(
      assistantContent([
        { type: "thinking", thinking: "" },
        { type: "thinking", text: "Checking the result" },
      ]).thinking,
    ).toBe("Checking the result");
  });
});
