import { describe, expect, it } from "vitest";
import { parseProfileSuggestions } from "./assistant-profile-digest.js";

describe("assistant profile suggestion validation", () => {
  const messages = ["I prefer concise replies"];
  it("accepts only evidence-backed preferences", () => {
    expect(parseProfileSuggestions('[{"title":"Style","content":"Prefers concise replies","evidence":"prefer concise"}]', messages)).toHaveLength(1);
  });
  it.each([
    '[{"title":"Style","content":"Prefers concise replies","evidence":"invented"}]',
    '[{"title":"Style","content":"Prefers concise replies","evidence":"prefer concise","scope":"all"}]',
    '[{"title":"Style","content":"Prefers concise replies","evidence":"prefer concise"},{"title":"Style","content":"Prefers concise replies","evidence":"prefer concise"},{"title":"Style","content":"Prefers concise replies","evidence":"prefer concise"}]',
    'not json',
  ])("rejects malformed or unsupported output %s", (value) => {
    expect(() => parseProfileSuggestions(value, messages)).toThrow();
  });
});