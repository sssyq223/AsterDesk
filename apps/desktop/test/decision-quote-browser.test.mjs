import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { launchIsolatedBrowser } from "./helpers/isolated-browser.mjs";

const require = createRequire(import.meta.url);
const { build } = require(require.resolve("esbuild", { paths: [require.resolve("vite")] }));
const { compile } = require("tailwindcss");
const desktop = fileURLToPath(new URL("..", import.meta.url));
const root = join(desktop, "../..");
const modulePath = path => JSON.stringify(path.replaceAll("\\", "/"));

test("terminal question bubbles match user geometry and wrap the complete record", { timeout: 180000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), "asterdesk-question-bubble-"));
  let browser;
  let server;
  try {
    const entry = join(directory, "fixture.tsx");
    writeFileSync(entry, `
import React from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { DecisionQuote, MessageFrame } from ${modulePath(join(root, "packages/chat-ui/src/transcript.tsx"))};
import ${modulePath(join(root, "packages/chat-ui/src/typography.css"))};
import ${modulePath(join(desktop, "src/styles/tokens.css"))};
import ${modulePath(join(desktop, "src/styles/base.css"))};
import ${modulePath(join(desktop, "src/styles/messages.css"))};
import ${modulePath(join(desktop, "src/styles/prose.css"))};
import ${modulePath(join(desktop, "src/styles/chat-readability.css"))};
const t = (key, options) => options?.defaultValue ?? key;
const question = "Please review the complete question before choosing. 请阅读完整问题再选择。".repeat(12) + "\\n" + "long-token-".repeat(40);
const answer = "Allow at most two calls";
function Fixture() {
  return <main className="thread-content" style={{ width: '100%', padding: 20, overflow: 'auto', height: '100%' }}>
    <section id="short">
      <MessageFrame rowProps={{ className: 'message-row user' }} content={<div className="message-user-text">{answer}</div>} />
      <DecisionQuote request={{ requestId: 'short', questions: [{ question: 'Continue?', options: [answer] }] }} answers={[[answer]]} status="answered" t={t} />
    </section>
    <section id="long">
      <MessageFrame rowProps={{ className: 'message-row user' }} content={<div className="message-user-text">{question}</div>} />
      <DecisionQuote request={{ requestId: 'long', questions: [{ question, options: [answer] }, { question: 'Another question', options: [answer] }] }} answers={[[answer], [answer.repeat(40)]]} status="answered" t={t} />
    </section>
  </main>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
`);
    await build({
      entryPoints: [entry], outfile: join(directory, "bundle.js"), bundle: true,
      platform: "browser", format: "esm", jsx: "automatic", logLevel: "silent",
      nodePaths: [join(desktop, "node_modules")],
      alias: {
        "@asterdesk/shared": join(root, "packages/shared/src/index.ts"),
        "@asterdesk/chat-ui/messages.css": join(root, "packages/chat-ui/src/messages.css"),
        "@asterdesk/chat-ui/prose.css": join(root, "packages/chat-ui/src/prose.css"),
        "@asterdesk/chat-ui/readability.css": join(root, "packages/chat-ui/src/readability.css"),
      },
    });
    // Compile the production @theme declarations so geometry uses the actual
    // leading/radius/weight tokens rather than the browser's missing-var defaults.
    const stylesheet = join(directory, "bundle.css");
    const compiled = await compile(readFileSync(stylesheet, "utf8"));
    writeFileSync(stylesheet, compiled.build([]));
    server = createServer((request, response) => {
      if (request.url === "/bundle.js" || request.url === "/bundle.css") {
        response.setHeader("Content-Type", request.url.endsWith("css") ? "text/css" : "text/javascript");
        response.end(readFileSync(join(directory, request.url.slice(1))));
      } else {
        response.end('<html data-theme="light"><head><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script type="module" src="/bundle.js"></script></body></html>');
      }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    browser = await launchIsolatedBrowser(directory);
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.locator(".asktool-quote-bubble").waitFor();

    for (const theme of ["light", "dark"]) {
      for (const width of [320, 640, 1000]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height: 1000, deviceScaleFactor: 1, mobile: false });
        for (const custom of [false, true]) {
          await page.evaluate(({ theme, custom }) => {
            document.documentElement.dataset.theme = theme;
            document.documentElement.style.cssText = custom
              ? '--appearance-user-bg: #223344; --appearance-user-fg: #ddeeff; --font-scale: 1.25'
              : '';
          }, { theme, custom });
          const measurements = await page.evaluate(() => {
            const metrics = node => {
              const box = node.getBoundingClientRect();
              const style = getComputedStyle(node);
              return { left: box.left, right: box.right, width: box.width, height: box.height,
                top: box.top, bottom: box.bottom, font: style.fontSize, leading: style.lineHeight, weight: style.fontWeight,
                color: style.color, background: style.backgroundColor, padding: style.padding,
                radius: style.borderRadius, whitespace: style.whiteSpace, overflow: node.scrollWidth > node.clientWidth + 1 };
            };
            return ['short', 'long'].map(id => {
              const section = document.getElementById(id);
              const bubble = section.querySelector('.asktool-quote-bubble');
              const question = bubble.querySelector('.asktool-quote-question');
              const answer = bubble.querySelector('.asktool-quote-answer');
              return { user: metrics(section.querySelector('.message-bubble')), bubble: metrics(bubble),
                question: metrics(question), answer: metrics(answer),
                allFit: [...section.querySelectorAll('.asktool-quote-bubble, .asktool-quote-question, .asktool-quote-answer')].every(node => node.scrollWidth <= node.clientWidth + 1) };
            });
          });
          for (const [index, item] of measurements.entries()) {
            const context = JSON.stringify({ theme, width, custom, index });
            assert.ok(parseFloat(item.user.leading) > 0, `production line-height token: ${context}`);
            for (const property of ["font", "leading", "weight", "color", "background", "padding", "radius"]) {
              assert.equal(item.bubble[property], item.user[property], `${property}: ${context}`);
            }
            assert.ok(Math.abs(item.bubble.right - item.user.right) < 1, `right alignment: ${context}`);
            assert.ok(Math.abs(item.bubble.width - item.user.width) < 1, `same content/cap width: ${context}`);
            assert.equal(item.answer.color, item.user.color, `answer ink: ${context}`);
            assert.equal(item.answer.weight, item.user.weight, `answer weight: ${context}`);
            assert.equal(item.answer.leading, item.user.leading, `answer leading: ${context}`);
            assert.equal(item.question.font, item.user.font, `question size: ${context}`);
            assert.equal(item.question.leading, item.user.leading, `question leading: ${context}`);
            assert.equal(item.question.whitespace, "pre-wrap", `preserve line breaks: ${context}`);
            assert.ok(Math.abs(item.answer.top - item.question.bottom) < 1, `continuous line spacing: ${context}`);
            assert.ok(item.allFit, `no horizontal clipping: ${context}`);
          }
          assert.ok(measurements[1].question.height > parseFloat(measurements[1].question.leading) * 2, 'long question wraps');
        }
      }
    }
    await page.locator("#long .asktool-quote-bubble").click();
    await page.locator("dialog[open]").waitFor();
    assert.match(await page.locator("dialog[open]").textContent(), /long-token-/);
    await page.evaluate(() => document.querySelector('dialog .asktool-dialog-close').click());
    await page.waitForFunction(() => !document.querySelector('dialog'));
  } finally {
    await browser?.close();
    if (server) await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});
