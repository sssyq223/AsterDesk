import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@asterdesk/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * Issue #449: assistant replies that emit TeX `\[ … \]` display delimiters used
 * to reach the transcript as raw text. These cases render the real
 * `Markdown.tsx` through Vite SSR, so the whole production chain runs:
 * block splitting, `remark-math`, the TeX bracket normalizer, `rehype-raw`,
 * `rehype-sanitize` and `rehype-katex`.
 */
test("TeX bracket math renders through the production Markdown pipeline", async () => {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const originalDocument = globalThis.document;
  try {
    // `useThemeMode` reads the theme off the document during render.
    globalThis.document = { documentElement: { dataset: {} } };
    const { Markdown } = await server.ssrLoadModule(
      "/src/components/Markdown.tsx",
    );
    const i18n = createInstance();
    await i18n.init({
      lng: "en",
      resources: { en: { translation: catalogs.en } },
    });
    const render = (source, animateStreaming = false) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(Markdown, { source, animateStreaming }),
        ),
      );
    const display = (html) => html.includes("katex-display");
    const inline = (html) =>
      html.includes('class="katex"') && !html.includes("katex-display");

    // The issue's exact replies: a display formula on its own lines.
    const issueMultiline = render("\\[\nD \\leftrightarrow H\n\\]");
    assert.match(issueMultiline, /katex-display/);
    assert.doesNotMatch(issueMultiline, /\\\[/);
    const issueText = render(
      "\\[\n\\text{Data-RSI} \\leftrightarrow \\text{Harness-RSI}\n\\]",
    );
    assert.match(issueText, /katex-display/);
    // KaTeX keeps the TeX source in its MathML annotation, so only the bracket
    // delimiters (which used to leak as visible text) are checked here.
    assert.doesNotMatch(issueText, /\\\[|\\\]/);

    // TeX brackets are display math in every position, not only as a block:
    // `rehype-sanitize` has to keep `remark-math`'s math class for this to hold.
    for (const source of [
      "\\[a+b\\]",
      "Formally \\[ a+b \\] holds.",
      "Here is the mapping:\n\\[\nD \\leftrightarrow H\n\\]",
      "prose in between\n\n\\[\nX \\leftrightarrow Y\n\\]",
    ]) {
      assert.equal(display(render(source)), true, `expected display math: ${source}`);
    }

    // Inline code never turns into math. Fenced blocks and mermaid fences are
    // exercised at DOM level instead: `HighlightedCode` reads a browser-only
    // external store, so a fenced block cannot be server-rendered at all.
    const codeSpan = render("run `\\(inline\\)` now");
    assert.match(codeSpan, /<code[^>]*>\\\(inline\\\)<\/code>/);
    assert.doesNotMatch(codeSpan, /katex/);

    // Escaped and unmatched markers stay literal.
    assert.doesNotMatch(render("\\\\(escaped\\\\)"), /katex/);
    assert.doesNotMatch(render("text \\(unmatched"), /katex/);

    // Issue #541: display math whose body puts `=`, `-`, `+` or `*` on their
    // own lines used to be shredded by marked's block lexer (setext headings /
    // list markers), which left `\[` and `\]` in different blocks so the
    // delimiters escaped through as literal `[` / `]` and the equation body
    // rendered as prose. All four markers must now stay inside one math node.
    const setextEquals = render(
      "\\[\n\\mathbf{a}\n=\n\\frac{\\partial\\mathbf{u}}{\\partial t}\n\\]",
    );
    assert.match(setextEquals, /katex-display/);
    assert.doesNotMatch(setextEquals, /<h[1-6][ >]/);
    assert.doesNotMatch(setextEquals, /\\\[|\\\]/);

    const setextDash = render("\\[\nx\n-\ny\n\\]");
    assert.match(setextDash, /katex-display/);
    assert.doesNotMatch(setextDash, /<h[1-6][ >]/);

    const listPlus = render(
      "\\[\n\\boxed{\na\n+\nb\n+\nc\n}\n\\]",
    );
    assert.match(listPlus, /katex-display/);
    assert.doesNotMatch(listPlus, /<(ul|ol|li)[ >]/);
    assert.doesNotMatch(listPlus, /\\\[|\\\]/);

    const listStar = render("\\[\n*\na\n\\]");
    assert.match(listStar, /katex-display/);
    assert.doesNotMatch(listStar, /<(ul|ol|li)[ >]/);

    const prices = render("你说的是黑五 US$99.99／年。这里只显示 US$179.99。**你说得对，我们要找的是黑五 US$99.99／年的优惠。**目前还需核实。", false);
    assert.doesNotMatch(prices, /class="katex|\*\*/);
    assert.match(prices, /US\$99\.99／年/);
    assert.match(prices, /US\$179\.99/);
    assert.match(prices, /<strong\b[^>]*>你说得对，我们要找的是黑五 US\$99\.99／年的优惠。<\/strong>目前/);

    for (const streaming of [false, true]) {
      const chinese = render("**不一定，我刚才把“会员抢先优惠”解释得太确定了。**目前没有核实到完整官方条款。", streaming);
      assert.match(chinese, /<strong\b/);
      assert.doesNotMatch(chinese, /\*\*/);
      const nested = render("**中文句号。**后接中文，**含有[链接](https://example.com)的粗体。**继续。", streaming);
      assert.match(nested, /<strong\b/);
      assert.match(nested, /href="https:\/\/example.com"/);
      assert.doesNotMatch(nested, /\*\*/);
    }

    const code = render("`**中文。**后接中文 US$99.99 US$179.99`", false);
    assert.doesNotMatch(code, /<strong>|class="katex/);
    assert.match(code, /\*\*中文。\*\*后接中文 US\$99\.99 US\$179\.99/);

    for (const streaming of [false, true]) {
      const mixed = render("US$99.99，公式 $2x+1$，然后 \\[a+b\\]。\n\n第二段 US$179.99，再来 \\[c+d\\]。", streaming);
      assert.equal((mixed.match(/class="katex-display"/g) ?? []).length, 2);
      assert.equal((mixed.match(/class="katex"/g) ?? []).length, 3);
      assert.doesNotMatch(mixed, /\\\[|\\\]/);
    }

    for (const streaming of [false, true]) {
      const source = "US$99.99 **中文。**后续\n\nUS$179.99 **第二段。**继续";
      const positioned = render(source, streaming);
      const ranges = [...positioned.matchAll(/<strong\b[^>]*data-source-start="(\d+)" data-source-end="(\d+)"/g)];
      assert.deepEqual(ranges.map(([, start, end]) => source.slice(Number(start), Number(end))), ["**中文。**", "**第二段。**"]);
      assert.match(positioned, new RegExp(`data-source-end="${source.length}"`));
    }
    const links = render("[价格链接](https://example.com/US$99) 和 https://example.com/$179");
    assert.match(links, /href="https:\/\/example.com\/US\$99"/);
    assert.match(links, /href="https:\/\/example.com\/\$179"/);
  } finally {
    globalThis.document = originalDocument;
    await server.close();
  }
});
