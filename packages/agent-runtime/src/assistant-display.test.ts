import { describe, expect, it } from "vitest";
import { applyMessageUpdate, cumulativeDelta, orderedAssistantParts, toWireMessageUpdate, type UiMessage } from "@asterdesk/shared";
import { assistantDisplayChanged, projectAssistantDisplay } from "./assistant-display.js";

const empty: UiMessage = {
  id: "assistant", role: "assistant", content: "", createdAt: "2027-01-01T00:00:00Z",
};
const searched = () => projectAssistantDisplay({ content: [
  { type: "text", text: "a" },
  { type: "hostedSearch", phase: "web_search_call", blockId: "one", status: "completed" },
  { type: "text", text: "b" },
] }, empty);

describe("assistant display snapshot replacement", () => {
  it("drops obsolete searches and same-length ranges on a text replacement", () => {
    const previous = searched();
    const next = projectAssistantDisplay({ content: [{ type: "text", text: "XY" }] }, previous);
    expect(next.content).toBe("XY");
    expect(next.hostedSearch).toBeUndefined();
    expect(orderedAssistantParts(next)).toEqual([{ type: "text", start: 0, end: 2 }]);
    expect(assistantDisplayChanged(previous, next)).toBe(true);
  });

  it("treats an explicit empty text block as a replacement, not a receipt", () => {
    const next = projectAssistantDisplay({ content: [{ type: "text", text: "" }] }, searched());
    expect(next.content).toBe("");
    expect(next.hostedSearch).toBeUndefined();
    expect(orderedAssistantParts(next)).toEqual([{ type: "text", start: 0, end: 0 }]);
  });

  it.each(["XY", "abc"])("clears removed search rounds across JSON delta transport to %s", (text) => {
    const previous = searched();
    const next = projectAssistantDisplay({ content: [{ type: "text", text }] }, previous);
    const change = cumulativeDelta(previous.content, text);
    const event = toWireMessageUpdate({ type: "message_update", message: next,
      deltaText: change.delta, ...(change.reset ? { resetText: true } : {}) });
    const received = applyMessageUpdate(previous, JSON.parse(JSON.stringify(event)));
    expect(received.content).toBe(text);
    expect(received.hostedSearch).toBeUndefined();
    expect(orderedAssistantParts(received)).toEqual([{ type: "text", start: 0, end: text.length }]);
  });

  it("preserves a coherent display on an empty final receipt", () => {
    const previous = searched();
    const next = projectAssistantDisplay({ content: [] }, previous);
    expect(next).toEqual(previous);
    expect(orderedAssistantParts(next)).toEqual(previous.assistantParts);
    expect(assistantDisplayChanged(previous, next)).toBe(false);
  });

  it("publishes structural changes even when the flattened text is unchanged", () => {
    const previous = projectAssistantDisplay({ content: [{ type: "text", text: "ab" }] }, empty);
    const next = searched();
    expect(next.content).toBe(previous.content);
    expect(assistantDisplayChanged(previous, next)).toBe(true);
  });
});
