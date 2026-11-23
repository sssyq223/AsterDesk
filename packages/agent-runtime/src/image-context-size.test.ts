import { describe, expect, it } from "vitest";
import type { Context } from "@earendil-works/pi-ai";
import { imageContextJsonSize } from "./image-context-size.js";

describe("image context JSON sizing", () => {
  it.each(["", "YWJj".repeat(100_000), "escaped \" \\ \n\t\b\f\r\u0000", "中文😀", "\ud800x\udfff"])(
    "matches the original sizing without mutating payload %#", data => {
      const image = Object.freeze({ type: "image" as const, mimeType: "image/png", data });
      const context: Context = { systemPrompt: "中文 instructions", messages: [
        { role: "user", content: [image, { type: "text", text: "Inspect" }], timestamp: 1 },
        { role: "toolResult", toolName: "ViewImage", toolCallId: "image", isError: false,
          content: [image], timestamp: 2 },
      ] };
      const serialized = JSON.stringify(context);
      expect(imageContextJsonSize(context)).toEqual({ length: serialized.length,
        nonAscii: serialized.replace(/[\x00-\x7f]/g, "").length });
      expect(JSON.stringify(context)).toBe(serialized);
    },
  );
});
