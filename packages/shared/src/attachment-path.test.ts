import { describe, expect, it } from "vitest";
import { replayedAttachmentFileName } from "./attachment-path.js";

describe("replayedAttachmentFileName", () => {
  it("keeps the original extension after the hash suffix", () => {
    expect(replayedAttachmentFileName("shot.png", "1a2b3c4d5e6f")).toBe("shot-1a2b3c4d5e6f.png");
    expect(replayedAttachmentFileName("_49516165-6AF9-46B2-8D36-15F31D70280E_.png", "abc")).toBe(
      "_49516165-6AF9-46B2-8D36-15F31D70280E_-abc.png",
    );
  });

  it("appends the suffix when the name has no usable extension", () => {
    expect(replayedAttachmentFileName("notes", "abc")).toBe("notes-abc");
    expect(replayedAttachmentFileName(".png", "abc")).toBe(".png-abc");
    expect(replayedAttachmentFileName("trailing.", "abc")).toBe("trailing.-abc");
    expect(replayedAttachmentFileName("   ", "abc")).toBe("_-abc");
  });

  it("replaces unsafe characters before placing the suffix", () => {
    expect(replayedAttachmentFileName("my shot (1).PNG", "abc")).toBe("my_shot_1_-abc.PNG");
  });
});
