// Isolated production-bundle check; no running app, model, or user data needed.
// Build remote-web first. Supply Playwright and the browser executable via env.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { mobileClientHtml } from "../dist/mobile-client.js";
import { sidebarScript } from "../dist/generated/sidebar-bundle.js";
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.ASTERDESK_PLAYWRIGHT_MODULE || "playwright");
const browser = await chromium.launch({ headless: true, executablePath: process.env.ASTERDESK_BROWSER_EXECUTABLE });
const errors = [];
const requests = [];
try {
  // Load the real generated page styles and bundle, without connection/bootstrap code.
  const html = mobileClientHtml({ appVersion: "test", subprotocol: "racp.v1", mode: "lan" });
  const styles = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map(match => match[1]).join("\n");
  for (const width of [390, 768]) {
    const page = await browser.newPage();
    page.on("pageerror", error => errors.push(error.message));
    page.on("request", request => requests.push(request.url()));
    await page.setViewportSize({ width, height: 844 });
    await page.setContent(`<style>${styles}</style><main><section class="conversation"><div id="chat" class="thread-content timeline"></div></section><div id="interactionStack"></div></main>`);
    await page.addScriptTag({ content: sidebarScript });
    await page.evaluate(() => {
      const props = {
        groups: [{ request: { id: "u", role: "user", text: "Review the report" }, responses: [
          { id: "a1", role: "assistant", text: "First paragraph.\n\nSecond paragraph with **bold** and `code`." },
          { id: "t", role: "tool", toolName: "Read", toolStatus: "success", toolArgs: { path: "example.txt" }, toolResult: "Read result" },
          { id: "a2", role: "assistant", text: "## Report\n\n- [x] Done\n- [ ] Pending\n\n| Column | Value |\n| --- | --- |\n| a\\|b | longlonglonglonglonglonglonglonglonglonglong |\n\n```js\nconst value = 'longlonglonglonglonglonglonglonglonglonglonglong';\n```\n\n![blocked](https://tracker.invalid/pixel)" }
        ], metrics: { durationMs: 2000, steps: 1 } }],
        turnState: { active: false, startedAt: 1000, endedAt: 3000 },
        expandTools: true, hasMoreHistory: false, loadingHistory: false,
        displayText: m => m.text || "", modelLabel: () => "", timestamp: () => null,
        onSource() {}, onSideAsk() {}, onHistory() {}, toolAction: () => "read", toolLabel: () => "Read file"
      };
      AsterDeskSidebar.renderTranscript(document.querySelector("#chat"), props);
    });
    await page.locator(".tool-row-header").scrollIntoViewIfNeeded();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const metrics = await page.evaluate(() => {
      const style = selector => getComputedStyle(document.querySelector(selector));
      return {
        viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth,
        proseFont: style(".prose-chat").fontSize, toolFont: style(".tool-row-header").fontSize,
        proseLine: style(".prose-chat").lineHeight, toolLine: style(".tool-row-header").lineHeight,
        stepPadding: style(".turn-process-step > .message-row").paddingBlock,
        paragraphGap: style(".prose-chat p + p").marginTop,
        toolBorder: style(".tool-row-header").borderWidth,
        tasks: document.querySelectorAll('.prose-chat input[type="checkbox"]').length,
        images: document.querySelectorAll(".prose-chat img").length
      };
    });
    assert.equal(metrics.scrollWidth, metrics.viewport, "page must not overflow horizontally");
    assert.equal(metrics.proseFont, metrics.toolFont);
    assert.equal(metrics.proseLine, metrics.toolLine);
    assert.equal(metrics.stepPadding, "0px");
    assert.equal(metrics.toolBorder, "0px");
    assert.equal(metrics.tasks, 2);
    assert.equal(metrics.images, 0);
    assert.ok(parseFloat(metrics.paragraphGap) > 0);
    const tool = page.locator(".tool-row-header");
    await tool.click();
    await page.locator(".tool-row-body pre").first().waitFor({ state: "visible" });
    await tool.click();
    assert.equal(await page.locator(".tool-row-body pre").count(), 0);
    const group = page.locator(".tool-activity-group > .tool-activity-header");
    await group.click();
    assert.equal(await group.getAttribute("aria-expanded"), "false");
    await group.click();
    assert.equal(await group.getAttribute("aria-expanded"), "true");
    await page.locator(".turn-process > .tool-activity-header").click();
    assert.equal(await page.locator(".turn-process-step").count(), 0);
    assert.equal(await page.locator(".prose-chat h2").textContent(), "Report");
    await page.locator(".turn-process > .tool-activity-header").click();
    assert.equal(await page.locator(".turn-process-step").count(), 2);
    if (process.env.PI_SCRATCH_DIR) {
      mkdirSync(process.env.PI_SCRATCH_DIR, { recursive: true });
      await page.screenshot({ path: join(process.env.PI_SCRATCH_DIR, `shared-transcript-${width}.png`), fullPage: true });
    }
    console.log(JSON.stringify({ width, ...metrics }));
    await page.close();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(requests, [], "Markdown must not initiate network requests");
  // Desktop keeps its host renderer and imports the exact same prose/rhythm files.
  for (const [local, shared] of [["prose", "prose"], ["chat-readability", "readability"]]) {
    assert.match(readFileSync(new URL(`../../../apps/desktop/src/styles/${local}.css`, import.meta.url), "utf8"), new RegExp(`@asterdesk/chat-ui/${shared}\\.css`));
  }
  console.log("PASS: shared typography, narrow-screen overflow, Markdown safety, and disclosures");
} finally {
  await browser.close();
}
