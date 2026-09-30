import { describe, expect, it } from "vitest";
import { assistantContent } from "./agent-messages.js";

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
