import { describe, it, expect } from "vitest";
import { normalizeChoiceDetails, choiceWebUrl } from "./choice-options.js";
describe("generic choice details", () => {
  it("keeps bounded display metadata keyed by exact options", () => {
    const item = { option: "A", description: "A plan", imageUrl: "https://example.com/a.png", sourceUrl: "https://example.com/a", facts: [{ label: "Cost", value: "Unknown" }] };
    expect(normalizeChoiceDetails([item], ["A", "B"])).toEqual([item]);
  });
  it.each(["javascript:alert(1)", "file:///C:/secret", "data:text/html,x", "https://user:pass@example.com", "//example.com"])("rejects unsafe source %s", url => {
    expect(choiceWebUrl(url)).toBeUndefined();
    expect(normalizeChoiceDetails([{ option: "A", sourceUrl: url }], ["A"])).toBeUndefined();
  });
  it("rejects mismatched, duplicate, oversized and executable metadata", () => {
    for (const details of [[{ option: "B" }], [{ option: "A" }, { option: "A" }], [{ option: "A", description: "x".repeat(601) }], [{ option: "A", action: "purchase" }], [{ option: "A", imageUrl: "http://example.com/a" }], [{ option: "A", facts: Array(7).fill({ label: "x", value: "y" }) }]]) {
      expect(normalizeChoiceDetails(details, ["A"])).toBeUndefined();
    }
    expect(normalizeChoiceDetails(undefined, ["A"])).toBeUndefined();
  });
});
