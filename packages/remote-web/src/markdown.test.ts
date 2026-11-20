import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChatMarkdown } from "@asterdesk/chat-ui/markdown";
import { RemoteMarkdown } from "../browser/markdown";

const render = (text: string) => renderToStaticMarkup(createElement(RemoteMarkdown, { text }));

describe("shared remote Markdown", () => {
  it("uses the shared parser for nested lists, tasks, code and strikethrough", () => {
    const text = "1. **First**\n   - Nested `code`\n\n- [x] Done\n- [ ] Pending\n\n~~Removed~~\n\n```js\nconst x = '<tag>';\n```";
    const common = renderToStaticMarkup(createElement(ChatMarkdown, { children: text }));
    expect(render(text)).toBe(`<div class="message-text prose-chat">${common}</div>`);
    expect(common).toContain('<input type="checkbox" disabled="" checked=""/>');
    expect(common).toContain("<del>Removed</del>");
    expect(common).toContain("&lt;tag&gt;");
  });

  it("wraps a GFM table and preserves escaped pipes", () => {
    const html = render("| Column | Value |\n| --- | --- |\n| a\\|b | **bold** |");
    expect(html).toContain('<div class="table-wrap"><table>');
    expect(html).toContain("<td>a|b</td>");
    expect(html).toContain("<strong>bold</strong>");
  });

  it("keeps untrusted HTML inert and cannot auto-load an image", () => {
    const html = render('<script>alert(1)</script>\n\n<img src="https://tracker.invalid/a" onerror="alert(1)">\n\n![attachment](https://tracker.invalid/b)');
    expect(html).not.toMatch(/<(script|img|iframe)\b/);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("<span>attachment</span>");
  });

  it("permits only explicit web/mail links with safe new-tab attributes", () => {
    const html = render("[web](https://example.com) [email](mailto:a@example.com) [js](javascript:alert%281%29) [file](file:///C:/secret) [relative](/private) [data](data:text/html,hello)");
    expect(html).toContain('href="https://example.com" target="_blank" rel="noreferrer noopener"');
    expect(html).toContain('href="mailto:a@example.com"');
    expect(html.match(/href=/g)).toHaveLength(2);
    for (const label of ["js", "file", "relative", "data"]) expect(html).toContain(`<span>${label}</span>`);
  });
});
