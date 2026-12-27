import { describe, expect, it } from "vitest";
import { formatSessionLink, parseSessionLink, sessionLinkDisplayText, sessionLinkSpans } from "./session-link.js";

describe("session reference links", () => {
  it("round trips a title without treating it as a path or Markdown", () => {
    const link = formatSessionLink("source-123", "Review [A] \\ fix / 中文");
    const spans = sessionLinkSpans(`Continue ${link} please`);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ sessionId: "source-123", title: "Review [A] \\ fix / 中文", start: 9 });
    expect(parseSessionLink(spans[0].url)?.sessionId).toBe("source-123");
    expect(`Continue ${link} please`.slice(spans[0].start, spans[0].end)).toBe(link);
  });

  it("accepts bare links and preserves repeated references", () => {
    const url = "asterdesk://session/abc?title=My%20task";
    expect(sessionLinkSpans(`${url}\n${formatSessionLink("abc", "My task")}`)).toHaveLength(2);
    expect(parseSessionLink(url)).toMatchObject({ sessionId: "abc", title: "My task" });
  });

  it.each([
    "asterdesk://session/../secrets", "asterdesk://session/%2e%2e", "asterdesk://session/a%2fb",
    "asterdesk://session/a?path=C:/secrets", "asterdesk://session/a#other", "asterdesk://session/a/b",
    "asterdesk://user@session/a", "asterdesk://session:42/a", "javascript:alert(1)",
    "https://session/a", "asterdesk://session/", "asterdesk://session/a?title=%ZZ",
  ])("rejects malformed or unrelated destinations: %s", (url) => {
    expect(parseSessionLink(url)).toBeNull();
    expect(sessionLinkSpans(url)).toEqual([]);
  });

  it("does not turn code examples or images into active references", () => {
    const link = formatSessionLink("abc", "Task");
    expect(sessionLinkSpans(`\`${link}\`\n\`\`\`text\n${link}\n\`\`\`\n!${link}`)).toEqual([]);
  });

  it("stays self-contained when serialized into the inline mobile client script", () => {
    const standalone = new Function(`return (${formatSessionLink.toString()})`)() as typeof formatSessionLink;
    expect(standalone("session_1", "Hello [World]")).toBe(formatSessionLink("session_1", "Hello [World]"));
    expect(() => standalone("../bad", "x")).toThrow("Invalid session ID");
    const standaloneDisplay = new Function(`return (${sessionLinkDisplayText.toString()})`)() as typeof sessionLinkDisplayText;
    const link = formatSessionLink("session_1", "Hello [World]");
    expect(standaloneDisplay(`${link} — details`)).toBe("Hello [World] — details");
  });

  it("renders readable titles without altering code spans, images, or invalid URLs", () => {
    const link = formatSessionLink("905c1c4b", "Review [A] \\ fix / 中文");
    const bare = "asterdesk://session/abc?title=My%20task";
    expect(sessionLinkDisplayText(`${link}，这是什么bug`)).toBe("Review [A] \\ fix / 中文，这是什么bug");
    expect(sessionLinkDisplayText(`${bare} and \`${link}\` and !${link}`)).toBe(`My task and \`${link}\` and !${link}`);
    expect(sessionLinkDisplayText("[bad](asterdesk://session/../secrets) [bad2](asterdesk://session/a?title=%ZZ)"))
      .toBe("[bad](asterdesk://session/../secrets) [bad2](asterdesk://session/a?title=%ZZ)");
  });

  it("bounds titles without breaking emoji or throwing on malformed UTF-16", () => {
    const title = "😀".repeat(1001) + "\ud800";
    expect(sessionLinkSpans(formatSessionLink("abc", title))[0].title).toBe("😀".repeat(1000));
    expect(sessionLinkSpans(formatSessionLink("abc", "bad \ud800"))[0].title).toBe("bad �");
  });
});
