import assert from "node:assert/strict";
import test from "node:test";
import {
  getBrowserElementLabel,
  getBrowserToolSite,
  humanizeBrowserElementLabel,
} from "../src/lib/tool-display.ts";

test("an accessibility label is rewritten as prose", () => {
  // The row used to print `click e12`; the reader needs the control's own name.
  assert.equal(humanizeBrowserElementLabel('button "刷新"'), "“刷新”按钮");
  assert.equal(humanizeBrowserElementLabel('link "登录"'), "“登录”链接");
  assert.equal(humanizeBrowserElementLabel('textbox "搜索"'), "“搜索”输入框");
  assert.equal(humanizeBrowserElementLabel('menuitem "文件"'), "“文件”菜单项");
});

test("an unmapped role never leaks its raw identifier", () => {
  // `nonexistentrole` is a protocol value, not user-facing copy.
  assert.equal(humanizeBrowserElementLabel('nonexistentrole "东西"'), "“东西”");
  assert.equal(humanizeBrowserElementLabel("Generic"), "Generic");
  assert.equal(humanizeBrowserElementLabel(""), "");
});

test("the clicked element is read from every shape the host result takes", () => {
  // Live rows, imported rows and error envelopes all wrap the payload
  // differently, so all three have to resolve to the same sentence.
  assert.equal(getBrowserElementLabel({ label: 'button "刷新"' }), "“刷新”按钮");
  assert.equal(
    getBrowserElementLabel({ details: { label: 'link "登录"' } }),
    "“登录”链接",
  );
  assert.equal(
    getBrowserElementLabel({
      content: [{ type: "text", text: JSON.stringify({ label: 'textbox "搜索"' }) }],
    }),
    "“搜索”输入框",
  );
  assert.equal(getBrowserElementLabel({ result: { label: 'button "关闭"' } }), "“关闭”按钮");
});

test("a result without a label stays empty instead of inventing one", () => {
  assert.equal(getBrowserElementLabel({ ok: true }), "");
  assert.equal(getBrowserElementLabel(null), "");
  assert.equal(getBrowserElementLabel("nope"), "");
});

test("the site is resolved from the args or the resulting page", () => {
  assert.equal(
    getBrowserToolSite({ action: "click", url: "https://www.github.com/a/b" }, null),
    "github.com",
  );
  assert.equal(
    getBrowserToolSite({ action: "click" }, { details: { page: { url: "https://mail.google.com" } } }),
    "mail.google.com",
  );
  assert.equal(
    getBrowserToolSite({ action: "click" }, { state: { url: "https://news.ycombinator.com" } }),
    "news.ycombinator.com",
  );
  // An `about:blank` guest or a relative path has no site to name.
  assert.equal(getBrowserToolSite({ action: "click", url: "not a url" }, null), "");
  assert.equal(getBrowserToolSite({ action: "click" }, null), "");
});
