import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  chatUrlTransform,
  decodeLocalFileHref,
  displayPathFor,
  encodeLocalFileHref,
  fileUrlToLocalPath,
  isWindowsAbsolutePath,
  linkifyMdastTree,
  localPathFromLinkDestination,
  LOCAL_FILE_HREF_SCHEME,
  remarkChatFileLinks,
  resolvePreviewTarget,
  splitChatText,
} from "../src/lib/chat-links.ts";

const markdownSource = await readFile(
  new URL("../src/components/Markdown.tsx", import.meta.url),
  "utf8",
);

test("only validated session links survive chat URL sanitization", () => {
  const url = "asterdesk://session/abc?title=Task";
  assert.equal(chatUrlTransform(url), url);
  for (const invalid of ["asterdesk://session/../secrets", "asterdesk://elsewhere/abc", "asterdesk://session/abc?path=secret"])
    assert.equal(chatUrlTransform(invalid), "");
  const tree = { type: "root", children: [{ type: "paragraph", children: [{ type: "link", url, children: [{ type: "text", value: "Task" }] }] }] };
  linkifyMdastTree(tree, "D:/project");
  assert.equal(tree.children[0].children[0].url, url);
});

/*
 * The reported message linked a scratch-directory script with
 * `[打开清理脚本](C:\Users\...\Reset-Assistant.cmd)`. It painted as underlined
 * text that did nothing on click, showed no path on hover, and offered no
 * context menu: micromark percent-encodes the backslashes and eats `\.` as an
 * escape, react-markdown's default URL transform blanks a destination whose
 * scheme is not http(s)/irc/mailto/xmpp, and rehype-sanitize then drops the
 * href, leaving the anchor with `href === undefined`. These tests pin the
 * pipeline that carries such a path through instead.
 */
const SCRATCH_SCRIPT =
  "C:\\Users\\LENOVO\\.asterdesk\\scratch\\538cc749-8180-410f-923b-d57e40a674ed\\Reset-Assistant.cmd";

test("a local path survives the href encoding round trip", () => {
  assert.equal(decodeLocalFileHref(encodeLocalFileHref(SCRATCH_SCRIPT)), SCRATCH_SCRIPT);
  assert.equal(
    decodeLocalFileHref(encodeLocalFileHref("C:\\报告 目录\\构建 脚本.cmd")),
    "C:\\报告 目录\\构建 脚本.cmd",
  );
  assert.equal(decodeLocalFileHref("asterdesk-file:"), null);
  assert.equal(decodeLocalFileHref("https://example.com/a.cmd"), null);
  assert.equal(decodeLocalFileHref(undefined), null);
  assert.equal(decodeLocalFileHref(null), null);
});

test("only Windows drive and UNC destinations become local paths", () => {
  assert.equal(isWindowsAbsolutePath(SCRATCH_SCRIPT), true);
  assert.equal(isWindowsAbsolutePath("C:/Users/me/a.cmd"), true);
  assert.equal(isWindowsAbsolutePath("\\\\server\\share\\a.cmd"), true);
  // POSIX absolutes stay workspace-rooted URLs, and prose is not a path.
  assert.equal(isWindowsAbsolutePath("/root/dir/a.js"), false);
  assert.equal(isWindowsAbsolutePath("src/a.ts"), false);

  assert.equal(localPathFromLinkDestination(SCRATCH_SCRIPT), SCRATCH_SCRIPT);
  assert.equal(localPathFromLinkDestination(`<${SCRATCH_SCRIPT}>`), SCRATCH_SCRIPT);
  assert.equal(
    localPathFromLinkDestination("file:///C:/Users/me/a%20b.cmd"),
    "C:/Users/me/a b.cmd",
  );
  assert.equal(localPathFromLinkDestination("~/Downloads/a.cmd"), null);
  assert.equal(localPathFromLinkDestination("/root/dir/a.js"), null);
  assert.equal(localPathFromLinkDestination("https://example.com/a.cmd"), null);
  assert.equal(localPathFromLinkDestination(""), null);
});

test("file urls unwrap to a path and refuse remote hosts", () => {
  assert.equal(fileUrlToLocalPath("file:///C:/dir/a.cmd"), "C:/dir/a.cmd");
  assert.equal(fileUrlToLocalPath("file://localhost/C:/dir/a.cmd"), "C:/dir/a.cmd");
  assert.equal(fileUrlToLocalPath("file://server/share/a.cmd"), null);
  assert.equal(fileUrlToLocalPath("file:///C:/dir/a.cmd#L1"), "C:/dir/a.cmd");
  assert.equal(fileUrlToLocalPath("https://example.com/a.cmd"), null);
});

test("the url transform keeps the internal scheme and still blocks script urls", () => {
  const encoded = encodeLocalFileHref(SCRATCH_SCRIPT);
  assert.equal(chatUrlTransform(encoded), encoded);
  assert.equal(chatUrlTransform("https://example.com/a"), "https://example.com/a");
  assert.equal(chatUrlTransform("mailto:a@b.c"), "mailto:a@b.c");
  assert.equal(chatUrlTransform("./docs/a.md"), "./docs/a.md");
  assert.equal(chatUrlTransform("/root/dir/a.js"), "/root/dir/a.js");
  assert.equal(chatUrlTransform("src/a.ts#L4"), "src/a.ts#L4");
  // The allow list is react-markdown's, so these stay stripped.
  assert.equal(chatUrlTransform("javascript:alert(1)"), "");
  assert.equal(chatUrlTransform("data:text/html,<b>x</b>"), "");
  assert.equal(chatUrlTransform("vbscript:msgbox"), "");
  assert.equal(chatUrlTransform("file:///C:/dir/a.cmd"), "");
});

test("the remark pass reads the destination from the source, not the parsed url", () => {
  // What micromark produced for the reported message: `\` encoded, `\.` eaten.
  const parsedUrl =
    "C:%5CUsers%5CLENOVO.asterdesk%5Cscratch%5C538cc749-8180-410f-923b-d57e40a674ed%5CReset-Assistant.cmd";
  const source = `[打开清理脚本](${SCRATCH_SCRIPT})`;
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [
          {
            type: "link",
            url: parsedUrl,
            position: { start: { offset: 0 }, end: { offset: source.length } },
            children: [{ type: "text", value: "打开清理脚本" }],
          },
        ],
      },
    ],
  };
  remarkChatFileLinks(null, null)()(tree, { value: source });
  const url = tree.children[0].children[0].url;
  // The escape-damaged url would have opened `LENOVO.asterdesk`; the source
  // span keeps the real separator.
  assert.equal(decodeLocalFileHref(url), SCRATCH_SCRIPT);
  assert.equal(chatUrlTransform(url), url);
});

test("link nodes without a source span still resolve through their url", () => {
  const tree = {
    type: "root",
    children: [{ type: "link", url: "C:/Users/me/a.cmd", children: [] }],
  };
  linkifyMdastTree(tree, null);
  assert.equal(decodeLocalFileHref(tree.children[0].url), "C:/Users/me/a.cmd");
  // Remote, relative, and already-encoded destinations are left alone.
  const untouched = {
    type: "root",
    children: [
      { type: "link", url: "https://example.com/a", children: [] },
      { type: "link", url: "src/a.ts", children: [] },
    ],
  };
  linkifyMdastTree(untouched, null);
  assert.equal(untouched.children[0].url, "https://example.com/a");
  assert.equal(untouched.children[1].url, "src/a.ts");
});

test("generated image destinations survive markdown without losing scratch paths", () => {
  for (const destination of [
    "C:/Users/test/.asterdesk/scratch/session/generated.png",
    String.raw`C:\Users\test\.asterdesk\scratch\session\generated.png`,
    "<C:/Users/test/.asterdesk/scratch/session/image with spaces.png>",
    "file:///C:/Users/test/.asterdesk/scratch/session/generated.png",
  ]) {
    const source = `![Generated](${destination})`;
    const node = { type: "image", url: "C:/damaged-by-markdown.png", position: { start: { offset: 0 }, end: { offset: source.length } } };
    linkifyMdastTree({ type: "root", children: [node] }, "D:/unrelated-project", null, source);
    const expected = destination.startsWith("file:") ? fileUrlToLocalPath(destination) : destination.replace(/^<|>$/g, "");
    assert.equal(decodeLocalFileHref(node.url), expected);
    assert.equal(chatUrlTransform(node.url), node.url);
  }
  assert.match(markdownSource, /src: \[\.\.\.\(defaultSchema\.protocols\?\.src \?\? \[\]\), LOCAL_FILE_HREF_SCHEME\]/);
  assert.match(markdownSource, /const localRef = decodeLocalFileHref\(source\) \?\? rel \?\? attachmentRef/);
});

test("reference images preserve definition paths while remote and unsafe schemes stay unchanged", () => {
  const path = String.raw`C:\Users\test\.asterdesk\scratch\generated.png`;
  const source = `[image]: ${path} "Generated"`;
  const definition = { type: "definition", url: "C:/damaged.png", position: { start: { offset: 0 }, end: { offset: source.length } } };
  linkifyMdastTree({ type: "root", children: [definition] }, null, null, source);
  assert.equal(decodeLocalFileHref(definition.url), path);
  for (const url of ["https://example.org/a.png", "images/a.png", "javascript:alert(1)", "data:text/html,x"]) {
    const image = { type: "image", url };
    linkifyMdastTree({ type: "root", children: [image] }, null);
    assert.equal(image.url, url);
  }
  assert.equal(chatUrlTransform("javascript:alert(1)"), "");
  assert.equal(chatUrlTransform("data:text/html,x"), "");
});

test("a tooltip names the file the link opens", () => {
  assert.equal(displayPathFor("apps/a.ts", "D:\\AsterDesk"), "D:\\AsterDesk\\apps\\a.ts");
  assert.equal(displayPathFor("apps/a.ts", "/home/me/project"), "/home/me/project/apps/a.ts");
  assert.equal(displayPathFor("apps/a.ts", null), "apps/a.ts");
});

test("the renderer wires the transform, the scheme, and the path tooltip", () => {
  assert.match(markdownSource, /urlTransform=\{chatUrlTransform\}/);
  assert.match(
    markdownSource,
    /href: \[\.\.\.\(defaultSchema\.protocols\?\.href \?\? \[\]\), LOCAL_FILE_HREF_SCHEME, SESSION_LINK_SCHEME\]/,
  );
  assert.match(markdownSource, /const localFilePath = decodeLocalFileHref\(href\);/);
  assert.match(markdownSource, /title=\{anchorTitle\}/);
  assert.equal(LOCAL_FILE_HREF_SCHEME, "asterdesk-file");
});

/*
 * The same gap from the other direction: a path the assistant wrapped in
 * backticks, and a bare Windows path typed straight into prose. Both were plain
 * text, because `inlineCode` was skipped outright and the scan only understood
 * `/`-separated shapes, so `C:\...` was chopped to its leaf name.
 */
const BARE_SCRIPT = "C:\\Users\\me\\scratch\\Reset-Assistant.cmd";

function paragraph(children) {
  return { type: "root", children: [{ type: "paragraph", children }] };
}

test("a backticked path becomes a link while real code stays code", () => {
  const tree = paragraph([
    { type: "inlineCode", value: BARE_SCRIPT },
    { type: "inlineCode", value: "npm run build" },
    { type: "inlineCode", value: "`literal`" },
  ]);
  linkifyMdastTree(tree, "D:\\AsterDesk");
  const [path, command, literal] = tree.children[0].children;
  assert.equal(path.type, "link");
  assert.equal(decodeLocalFileHref(path.url), BARE_SCRIPT);
  assert.equal(path.children[0].value, "Reset-Assistant.cmd", "the visible label uses the filename while the target keeps the full path");
  // A command with a space, and a snippet that is not a path, keep code styling.
  assert.equal(command.type, "inlineCode");
  assert.equal(command.value, "npm run build");
  assert.equal(literal.type, "inlineCode");
});

test("a bare windows path links even when it lives outside the workspace", () => {
  const tree = paragraph([
    { type: "text", value: `双击 ${BARE_SCRIPT} 运行。` },
  ]);
  linkifyMdastTree(tree, "D:\\AsterDesk");
  const link = tree.children[0].children.find((node) => node.type === "link");
  assert.ok(link, "the drive-qualified path must be linkified");
  // The whole path survives; the old scan matched only the `Reset-Assistant.cmd`
  // tail, which resolved to nothing outside the root and stayed plain text.
  assert.equal(decodeLocalFileHref(link.url), BARE_SCRIPT);
  assert.equal(link.children[0].value, "Reset-Assistant.cmd");
});

test("a drive path under the workspace still resolves to a workspace-relative target", () => {
  const target = resolvePreviewTarget("D:\\AsterDesk\\apps\\desktop\\package.json", "D:\\AsterDesk");
  assert.equal(target?.kind, "file");
  assert.equal(target?.path, "apps/desktop/package.json");
});

test("sentence punctuation stays outside the link", () => {
  // The scan is greedy, so `...\Reset-Assistant.cmd.` swallowed the period and
  // the whole reference then failed to resolve, leaving the path unlinked.
  const segments = splitChatText(`脚本在 ${BARE_SCRIPT}. 然后运行。`, "D:\\AsterDesk");
  const target = segments.find((segment) => segment.kind === "target");
  assert.ok(target, "the path before the period must still linkify");
  assert.equal(target.text, BARE_SCRIPT);
  assert.equal(segments.at(-1).text, ". 然后运行。");

  // A trailing colon or comma is punctuation too, not part of the path.
  for (const tail of [",", ";", "!", "?", "。", "，"]) {
    const parts = splitChatText(`${BARE_SCRIPT}${tail}`, "D:\\AsterDesk");
    assert.equal(
      parts.find((segment) => segment.kind === "target")?.text,
      BARE_SCRIPT,
      `trailing ${tail} must not be absorbed`,
    );
  }
});
