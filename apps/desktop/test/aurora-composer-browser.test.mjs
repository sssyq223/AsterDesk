import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import tailwindcss from "@tailwindcss/vite";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));

test("Aurora keeps session titles blue and image removal at the thumbnail's top right", {
  skip: !existsSync(browser) && "Set ASTERDESK_TEST_BROWSER to an installed Chromium browser",
  timeout: 90000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "asterdesk-aurora-composer-"));
  try {
    const entry = join(dir, "entry.jsx");
    const store = join(dir, "store.js");
    const i18n = join(dir, "i18n.js");
    writeFileSync(store, `export const useAppStore = select => select({ showToast() {} });
useAppStore.getState = () => ({ selectSession: async id => { globalThis.selectedSession = id; } });`);
    writeFileSync(i18n, "export const useTranslation = () => ({ t: key => key });");
    writeFileSync(entry, `
import React, { useState } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { flushSync } from ${modulePath(require.resolve("react-dom"))};
import ${modulePath(join(root, "src/styles/globals.css"))};
import ${modulePath(join(root, "src/styles/composer-image-preview.css"))};
import { formatSessionLink } from ${modulePath(join(root, "../../packages/shared/src/session-link.ts"))};
import { paintEditorValue, readEditorValue } from ${modulePath(join(root, "src/features/chat/composer/editor.ts"))};
import { copySessionReferenceSelection } from ${modulePath(join(root, "src/features/chat/composer/session-reference-clipboard.ts"))};
import { SessionReferenceAnchor } from ${modulePath(join(root, "src/features/sessions/SessionReferenceAnchor.tsx"))};
import { ComposerImageAttachments } from ${modulePath(join(root, "src/features/chat/composer/ComposerImageAttachments.tsx"))};
` + String.raw`
const title = '并行搜索并汇总 TODO';
const source = formatSessionLink('fixture-session', title);
const failures = [];
const check = (ok, message) => { if (!ok) failures.push(message); };
const images = [{ id: 'fixture-image', name: 'fixture.png', path: '/fixture.png', kind: 'image' }];
let opened = 0;
function Fixture() {
  const [attachments, setAttachments] = useState(images);
  return <div className="composer-shell" style={{ width: 460, margin: 30 }}>
    <ComposerImageAttachments disabled={false} controller={{ images: attachments, sources: new Map(), open() { opened++; } }}
      onRemove={id => setAttachments(items => items.filter(item => item.id !== id))} />
    <div className="composer-input" contentEditable suppressContentEditableWarning />
    <SessionReferenceAnchor link={{ sessionId: 'fixture-session', title, url: source.match(/\((.*)\)$/)[1] }} />
  </div>;
}
try {
  flushSync(() => createRoot(document.getElementById('root')).render(<Fixture />));
  const editor = document.querySelector('.composer-input');
  paintEditorValue(editor, 'Continue ' + source, new Map(), name => 'Remove ' + name,
    (removed, index) => { editor.dataset.removed = removed; editor.dataset.removedIndex = index; }, () => {});
  const reference = editor.querySelector('.composer-session-reference');
  const anchor = document.querySelector('.chat-session-reference');
  const image = document.querySelector('.composer-image-attachment');
  const open = document.querySelector('.composer-image-attachment-open');
  const remove = document.querySelector('.composer-image-attachment-remove');
  const baseline = () => ({ display: getComputedStyle(reference).display, background: getComputedStyle(reference).backgroundColor,
    color: getComputedStyle(reference).color, position: getComputedStyle(remove).position });
  const before = baseline();
  const blue = document.createElement('span');
  blue.style.color = 'var(--ds-file-link)'; document.body.append(blue);
  check(getComputedStyle(anchor).color === getComputedStyle(blue).color, 'base transcript must use link blue');
  check(getComputedStyle(anchor).backgroundColor === 'rgba(0, 0, 0, 0)', 'base transcript link must be transparent');
  check(anchor.querySelector('svg').getBoundingClientRect().width > 0, 'base transcript must retain its chat icon');
  check(getComputedStyle(anchor).textDecorationLine === 'none', 'base link must rest without an underline');
  anchor.focus();
  check(getComputedStyle(anchor).textDecorationLine === 'underline', 'keyboard focus must underline the link');
  anchor.blur();
  for (const theme of ['dark', 'light']) {
    document.documentElement.dataset.theme = theme;
    const style = getComputedStyle(reference);
    const titleStyle = getComputedStyle(reference.querySelector('.composer-chip-name'));
    const editorStyle = getComputedStyle(editor);
    for (const property of ['fontSize', 'lineHeight']) {
      check(titleStyle[property] === editorStyle[property],
        theme + ': session title ' + property + ' ' + titleStyle[property] + ' must match draft ' + editorStyle[property]);
    }
    check(style.color === getComputedStyle(blue).color, theme + ': pasted session title must use link blue');
    check(style.backgroundColor === 'rgba(0, 0, 0, 0)', theme + ': pasted session title must be transparent');
    check(parseFloat(style.paddingLeft) === 0 && parseFloat(style.paddingRight) === 0,
      theme + ': pasted session title must not have pill padding');
    const icon = reference.querySelector('.composer-chip-icon');
    check(icon.getBoundingClientRect().width > 0, theme + ': pasted session title must retain its chat icon');
    check(getComputedStyle(icon).color === style.color, theme + ': chat icon must follow the title color');
    check(reference.querySelector('.composer-chip-remove').getBoundingClientRect().width > 0,
      theme + ': pasted session title must retain its remove action');
  }
  document.documentElement.dataset.pluginTheme = 'plugin:local.aurora-scenic:aurora';
  for (const width of [460, 320]) {
    document.querySelector('.composer-shell').style.width = width + 'px';
    for (const node of [reference, anchor]) {
      const style = getComputedStyle(node);
      check(style.color === getComputedStyle(blue).color, width + ': session title must use Markdown link blue');
      check(style.backgroundColor === 'rgba(0, 0, 0, 0)', width + ': session title must not have a pill background');
      check(parseFloat(style.paddingLeft) === 0 && parseFloat(style.paddingRight) === 0, 'session title must not have pill padding');
    }
    const box = image.getBoundingClientRect(), close = remove.getBoundingClientRect();
    check(getComputedStyle(remove).position === 'absolute', 'image removal must keep absolute positioning');
    check(Math.abs(close.right - box.right - 5) < 1 && Math.abs(close.top - box.top + 5) < 1,
      width + ': image removal must sit at the top right');
    remove.focus();
    check(getComputedStyle(remove).opacity === '1', 'keyboard focus must reveal image removal');
    const target = document.elementFromPoint(close.x + close.width / 2, close.y + close.height / 2);
    check(target === remove || remove.contains(target), 'ribbon must not intercept image removal');
  }
  check(getComputedStyle(reference.querySelector('.composer-chip-icon')).display === 'none', 'session link must display its title without a chat icon');
  check(getComputedStyle(anchor.querySelector('svg')).display === 'none', 'transcript session link must display its title without a chat icon');
  check(readEditorValue(editor) === 'Continue ' + source, 'link styling must preserve canonical draft text');
  const range = document.createRange(); range.selectNodeContents(editor);
  const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
  const clipboard = new DataTransfer();
  check(copySessionReferenceSelection(editor, clipboard, false, () => {}), 'copy must recognize the session title');
  check(clipboard.getData('text/plain') === 'Continue ' + source, 'copy must preserve the Markdown link');
  reference.querySelector('.composer-chip-remove').click();
  check(editor.dataset.removed === source && editor.dataset.removedIndex === '9', 'session removal must keep its source and offset');
  anchor.click();
  check(globalThis.selectedSession === 'fixture-session', 'session navigation must keep its target');
  open.click(); check(opened === 1, 'thumbnail must remain clickable above the ribbon');
  // A loaded but unselected plugin stylesheet must leave the default theme intact.
  delete document.documentElement.dataset.pluginTheme;
  check(JSON.stringify(before) === JSON.stringify(baseline()), 'switching away must restore the original presentation');
  document.documentElement.dataset.pluginTheme = 'plugin:local.aurora-scenic:aurora';
  flushSync(() => remove.click());
  check(!document.querySelector('.composer-image-attachment'), 'removing the image must update the attachment strip');
  check(readEditorValue(editor) === 'Continue ' + source, 'removing the image must retain the text draft');
  document.getElementById('results').textContent = JSON.stringify({ failures });
} catch (error) {
  document.getElementById('results').textContent = JSON.stringify({ error: String(error), failures });
}
`);
    const bundle = await build({
      configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
      plugins: [tailwindcss(), { name: "isolated-aurora-host", enforce: "pre", resolveId(source) {
        if (source.endsWith("/stores/app-store")) return store;
        if (source === "react-i18next") return i18n;
      } }],
      resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: { write: false, minify: false, lib: { entry, name: "AuroraComposer", formats: ["iife"] } },
    });
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
    const script = output.find(item => item.type === "chunk").code;
    const styles = output.find(item => item.type === "asset" && item.fileName.endsWith(".css"))?.source;
    assert.equal(typeof styles, "string");
    const theme = readFileSync(join(root, "../../plugins/aurora-scenic-theme/themes/aurora.css"), "utf8");
    const page = join(dir, "test.html");
    writeFileSync(page, `<!doctype html><html data-theme="light"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'">
<style>${styles}</style><style>${theme}</style></head><body><div id="root"></div><pre id="results"></pre>
<script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
    const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
      "--window-size=1000,800", `--user-data-dir=${join(dir, "profile")}`,
      "--virtual-time-budget=4000", "--dump-dom", pathToFileURL(page).href,
    ], { encoding: "utf8", timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
    assert.ok(raw, "browser regression results missing");
    const result = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&amp;", "&"));
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.deepEqual(result.failures, []);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
