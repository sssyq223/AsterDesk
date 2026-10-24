import { describe, expect, it } from "vitest";
import { chatView, sharedChatCss } from "./chat-ui.js";
describe("shared chat views", () => {
  it("represents untrusted labels as text, never markup", () => {
    const label = '<img src=x onerror=alert(1)>';
    const view = chatView({ kind: "choice", label, selected: true });
    expect(view.children?.[1].text).toBe(label);
    expect(view.children?.[0].attributes?.["aria-hidden"]).toBe("true");
    expect(view.className).toContain("is-selected");
  });
  it("keeps separators conditional and supports absent duration", () => {
    expect(chatView({ kind: "summary", steps: "2 steps" }).children).toHaveLength(1);
    expect(chatView({ kind: "summary", elapsed: "3s", steps: "2 steps" }).children).toHaveLength(3);
    expect(chatView({ kind: "summary" }).children).toHaveLength(0);
  });
  it("preserves desktop timing typography and original separator spacing", () => {
    const rule = sharedChatCss.match(/\.turn-process-label > \.chat-process-summary\{([^}]+)\}/)?.[1];
    expect(rule).toContain("display:inline");
    expect(rule).toContain("font:inherit");
    expect(rule).toContain("color:inherit");
    expect(rule).toContain("gap:0");
    expect(sharedChatCss).toContain(".turn-process-label .chat-process-separator{opacity:1}");
    const separator = chatView({ kind: "summary", elapsed: "29s", steps: "6 steps" }).children?.[1];
    expect(separator?.className).toContain("transcript-meta-separator");
  });
  it("actions do not default to form submission", () => {
    const view = chatView({ kind: "action", label: "Allow", primary: true });
    expect(view.attributes?.type).toBe("button");
    expect(view.className).toContain("chat-action-primary");
    expect(sharedChatCss).toContain(":focus-visible");
    expect(sharedChatCss).toContain("prefers-reduced-motion");
  });
  it("can run without imports in the standalone mobile page", () => {
    const embedded = new Function("return (" + chatView.toString() + ")")();
    const input = {kind: "summary", elapsed: "2s", steps: "3 steps"} as const;
    expect(embedded(input)).toEqual(chatView(input));
  });
});
