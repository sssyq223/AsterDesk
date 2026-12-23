import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const streamState = vi.hoisted(() => ({
  calls: [] as Array<[string, boolean, boolean]>,
  displayed: null as string | null,
}));

vi.mock("@asterdesk/chat-ui/streaming-text", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@asterdesk/chat-ui/streaming-text")>();
  return {
    ...actual,
    useStreamingText(target: string, streaming: boolean, animate = true) {
      streamState.calls.push([target, streaming, animate]);
      return streamState.displayed ?? actual.useStreamingText(target, streaming, animate);
    },
  };
});

import { RemoteMarkdown } from "../browser/markdown";

const render = (text: string, streaming = false) =>
  renderToStaticMarkup(createElement(RemoteMarkdown, { text, streaming }));

beforeEach(() => {
  streamState.calls.length = 0;
  streamState.displayed = null;
});

describe("mobile streaming Markdown reveal", () => {
  it("renders the buffered display text instead of jumping to the full server text", () => {
    streamState.displayed = "第一行";
    const html = render("第一行\n\n后面的整段正文", true);

    expect(streamState.calls).toEqual([["第一行\n\n后面的整段正文", true, true]]);
    expect(html).toContain("prose-chat-streaming");
    expect(html.replace(/<[^>]*>/g, "")).toContain("第一行");
    expect(html).not.toContain("后面的整段正文");
  });

  it("wraps live prose words in fade spans without wrapping inline code", () => {
    const html = render("流式输出 `const value = 1` 继续", true);

    expect(html).toContain("prose-chat-streaming");
    expect(html).toContain('class="streaming-fade-segment"');
    expect(html.replace(/<[^>]*>/g, "")).toContain("流式输出 const value = 1 继续");
    expect(html).toContain("<code>const value = 1</code>");
    expect(html).not.toMatch(/<code[^>]*>[^<]*<span/);
  });

  it("keeps completed historical content immediate and outside the streaming style", () => {
    const html = render("第一行\n\n已完成正文");

    expect(streamState.calls).toEqual([["第一行\n\n已完成正文", false, false]]);
    expect(html).not.toContain("prose-chat-streaming");
    expect(html).not.toContain("streaming-fade-segment");
    expect(html).toContain("已完成正文");
  });
});
