import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeLocalFileHref,
  fileDirOf,
  getToolPreviewTarget,
  isHttpUrl,
  linkifyMdastTree,
  parseFileRef,
  remarkChatFileLinks,
  resolvePreviewTarget,
  splitChatText,
  toWorkspaceRel,
} from "../src/lib/chat-links.ts";

const ROOT = "/Users/dev/project";

test("parseFileRef accepts pathy tokens and strips line refs", () => {
  assert.equal(parseFileRef("apps/desktop/src/App.tsx"), "apps/desktop/src/App.tsx");
  assert.equal(parseFileRef("src/main.rs:42"), "src/main.rs");
  assert.equal(parseFileRef("src/main.rs:42:7"), "src/main.rs");
  assert.equal(parseFileRef("src/main.rs:42-48"), "src/main.rs");
  assert.equal(parseFileRef("./scripts/build.sh"), "./scripts/build.sh");
  assert.equal(parseFileRef("/abs/path/file.ts"), "/abs/path/file.ts");
  assert.equal(parseFileRef("docs/Makefile"), "docs/Makefile");
  assert.equal(parseFileRef("./README.md"), "./README.md");
  assert.equal(parseFileRef("../adr/0163.md"), "../adr/0163.md");
});

test("parseFileRef accepts bare names only with known extensions", () => {
  assert.equal(parseFileRef("README.md"), "README.md");
  assert.equal(parseFileRef("package.json"), "package.json");
  assert.equal(parseFileRef("Makefile"), "Makefile");
  // dotted identifiers in prose stay plain
  assert.equal(parseFileRef("store.messages"), null);
  assert.equal(parseFileRef("useAppStore.getState"), null);
  assert.equal(parseFileRef("i.e."), null);
});

test("parseFileRef rejects non-path text", () => {
  assert.equal(parseFileRef("hello world"), null);
  assert.equal(parseFileRef("a/b vs c/d"), null);
  assert.equal(parseFileRef("path/to/dir"), null);
  assert.equal(parseFileRef("foo.bar()"), null);
});

test("toWorkspaceRel maps absolute paths under the root and rejects escapes", () => {
  assert.equal(toWorkspaceRel(`${ROOT}/src/a.ts`, ROOT), "src/a.ts");
  assert.equal(toWorkspaceRel("/elsewhere/a.ts", ROOT), null);
  assert.equal(toWorkspaceRel(ROOT, ROOT), null);
  assert.equal(toWorkspaceRel("src/a.ts", ROOT), "src/a.ts");
  assert.equal(toWorkspaceRel("./src/a.ts", ROOT), "src/a.ts");
  assert.equal(toWorkspaceRel("../outside.ts", ROOT), null);
  assert.equal(toWorkspaceRel("~/anything.ts", ROOT), null);
  assert.equal(toWorkspaceRel("apps/../docs/foo.md", ROOT), "docs/foo.md");

test("Windows absolute tool paths normalize to workspace-relative preview targets", () => {
  const root = "D:/asterdesk-v0.15.1-custom";
  assert.equal(toWorkspaceRel("D:\\asterdesk-v0.15.1-custom\\apps\\desktop\\src\\styles\\responsive.css", root), "apps/desktop/src/styles/responsive.css");
  assert.equal(toWorkspaceRel("d:/AsterDesk-V0.15.1-CUSTOM/apps/desktop/src/styles/responsive.css", root), "apps/desktop/src/styles/responsive.css");
  assert.equal(toWorkspaceRel("C:\\other\\responsive.css", root), null);
  assert.deepEqual(getToolPreviewTarget({ path: "D:\\asterdesk-v0.15.1-custom\\apps\\desktop\\src\\styles\\responsive.css" }, root), { kind: "file", path: "apps/desktop/src/styles/responsive.css" });
});
});

test("toWorkspaceRel resolves ./ and ../ against a markdown file directory", () => {
  assert.equal(
    toWorkspaceRel("./0163.md", ROOT, "docs/adr"),
    "docs/adr/0163.md",
  );
  assert.equal(
    toWorkspaceRel("../spec/00-baseline.md", ROOT, "docs/adr"),
    "docs/spec/00-baseline.md",
  );
  assert.equal(
    toWorkspaceRel("../../outside.ts", ROOT, "docs/adr"),
    "outside.ts",
  );
  assert.equal(
    toWorkspaceRel("../../../outside.ts", ROOT, "docs/adr"),
    null,
  );
  // Unprefixed paths stay workspace-rooted even when a file base exists.
  assert.equal(
    toWorkspaceRel("apps/desktop/src/App.tsx", ROOT, "docs/adr"),
    "apps/desktop/src/App.tsx",
  );
});

test("fileDirOf returns the parent of a workspace-relative path", () => {
  assert.equal(fileDirOf("docs/adr/0163.md"), "docs/adr");
  assert.equal(fileDirOf("README.md"), "");
  assert.equal(fileDirOf("src/main.rs"), "src");
});

test("resolvePreviewTarget classifies urls and workspace files", () => {
  assert.deepEqual(resolvePreviewTarget("https://example.com/docs", ROOT), {
    kind: "url",
    url: "https://example.com/docs",
  });
  assert.deepEqual(resolvePreviewTarget("src/a.ts:10", ROOT), {
    kind: "file",
    path: "src/a.ts",
  });
  assert.deepEqual(resolvePreviewTarget("src/a.ts:10-18", ROOT), {
    kind: "file",
    path: "src/a.ts",
  });
  assert.deepEqual(resolvePreviewTarget("./README.md", ROOT, "docs"), {
    kind: "file",
    path: "docs/README.md",
  });
  assert.deepEqual(resolvePreviewTarget(`${ROOT}/src/a.ts`, ROOT), {
    kind: "file",
    path: "src/a.ts",
  });
  assert.equal(resolvePreviewTarget("/outside/root.ts", ROOT), null);
  assert.equal(isHttpUrl("ftp://example.com"), false);
});

test("getToolPreviewTarget reads path-like args and fetch urls", () => {
  assert.deepEqual(
    getToolPreviewTarget({ path: `${ROOT}/src/a.ts` }, ROOT),
    { kind: "file", path: "src/a.ts" },
  );
  assert.deepEqual(
    getToolPreviewTarget({ file_path: "src/b.ts" }, ROOT),
    { kind: "file", path: "src/b.ts" },
  );
  assert.equal(getToolPreviewTarget({ path: "/outside/a.ts" }, ROOT), null);
  assert.deepEqual(
    getToolPreviewTarget({ url: "https://example.com" }, ROOT),
    { kind: "url", url: "https://example.com" },
  );
  assert.equal(getToolPreviewTarget({ command: "ls" }, ROOT), null);
});

test("splitChatText linkifies embedded refs and keeps literals", () => {
  const segments = splitChatText(
    "看看 apps/desktop/src/App.tsx 和 https://example.com 吧",
    ROOT,
  );
  assert.deepEqual(
    segments.map((s) => s.kind),
    ["text", "target", "text", "target", "text"],
  );
  assert.deepEqual(segments[1].target, {
    kind: "file",
    path: "apps/desktop/src/App.tsx",
  });
  assert.equal(segments[1].label, "App.tsx");
  assert.deepEqual(segments[3].target, {
    kind: "url",
    url: "https://example.com",
  });
  // text with no refs comes back as one literal run
  assert.deepEqual(splitChatText("普通文本，没有链接。", ROOT), [
    { kind: "text", text: "普通文本，没有链接。" },
  ]);
});

test("a URL link stops at the CJK sentence that follows it", () => {
  // The tail used to be swallowed into the href, so hovering the URL
  // underlined the whole Chinese sentence after it.
  const text = 'https://linux.do/t/topic/3273214，看看这个能不能接项目里面"D:\\AsterDesk"，现在CUA会抢鼠标';
  const segments = splitChatText(text, ROOT);
  const link = segments.find((s) => s.kind === "target");
  assert.deepEqual(link.target, { kind: "url", url: "https://linux.do/t/topic/3273214" });
  assert.equal(link.text, "https://linux.do/t/topic/3273214");
  assert.equal(segments.map((s) => s.text).join(""), text);
  assert.equal(segments.filter((s) => s.kind === "target").length, 1);
  // A trailing ASCII comma is punctuation too, not part of the href.
  const comma = splitChatText("see https://example.com, then continue", ROOT);
  assert.equal(comma.find((s) => s.kind === "target").target.url, "https://example.com");
});

test("splitChatText resolves ./ files against the markdown base directory", () => {
  const segments = splitChatText("see ./0163.md and ../spec/foo.md", ROOT, "docs/adr");
  const files = segments.filter((s) => s.kind === "target" && s.target.kind === "file");
  assert.equal(files.length, 2);
  assert.deepEqual(files[0].target, { kind: "file", path: "docs/adr/0163.md" });
  assert.deepEqual(files[1].target, { kind: "file", path: "docs/spec/foo.md" });
});

test("splitChatText turns composer @paths into leaf-name chips", () => {
  const segments = splitChatText(
    'inspect @apps/desktop/src/App.tsx and @"my file.md" plus @/tmp/scratch/pasted/uuid-photo.png',
    ROOT,
  );
  const files = segments.filter((s) => s.kind === "target" && s.target.kind === "file");
  assert.equal(files.length, 3);
  assert.deepEqual(files[0].target, { kind: "file", path: "apps/desktop/src/App.tsx" });
  assert.equal(files[0].label, "App.tsx");
  assert.deepEqual(files[1].target, { kind: "file", path: "my file.md" });
  assert.equal(files[1].label, "my file.md");
  assert.deepEqual(files[2].target, {
    kind: "file",
    path: "/tmp/scratch/pasted/uuid-photo.png",
  });
  assert.equal(files[2].label, "uuid-photo.png");
});

test("linkifyMdastTree turns bare paths into links and skips code", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [{ type: "text", value: "See apps/desktop/src/App.tsx please" }],
      },
      { type: "inlineCode", value: "apps/desktop/src/App.tsx" },
      {
        type: "link",
        url: "https://example.com",
        children: [{ type: "text", value: "apps/desktop/src/App.tsx" }],
      },
    ],
  };
  linkifyMdastTree(tree, ROOT);
  assert.equal(tree.children[0].children[1].type, "link");
  assert.equal(tree.children[0].children[1].url, "apps/desktop/src/App.tsx");
  // A backticked path is a file reference: it becomes clickable, but the code
  // node stays inside the link so the path keeps its code styling.
  assert.equal(tree.children[1].type, "link");
  assert.equal(tree.children[1].url, "apps/desktop/src/App.tsx");
  assert.equal(tree.children[1].children[0].type, "inlineCode");
  assert.equal(tree.children[2].children[0].type, "text");
});

test("file references use compact names while retaining full targets, line refs and source spans", () => {
  const windows = String.raw`C:\Users\LENOVO\.asterdesk\scratch\task\apply-fixes.ps1`;
  const position = { start: { offset: 0 }, end: { offset: windows.length + 2 } };
  const tree = { type: "root", children: [
    { type: "inlineCode", value: windows, position },
    { type: "text", value: "See src/runtime.test.ts:42-51 and https://example.com/report.md" },
    { type: "inlineCode", value: "powershell -File " + windows },
    { type: "code", value: windows, lang: "powershell" },
  ] };
  linkifyMdastTree(tree, ROOT);
  assert.equal(tree.children[0].children[0].value, "apply-fixes.ps1");
  assert.equal(tree.children[0].children[0].position, position);
  assert.equal(decodeLocalFileHref(tree.children[0].url), windows);
  const file = tree.children.find(node => node.url === "src/runtime.test.ts");
  assert.equal(file.children[0].value, "runtime.test.ts:42-51");
  const http = tree.children.find(node => node.url === "https://example.com/report.md");
  assert.equal(http.children[0].value, "https://example.com/report.md");
  assert.equal(tree.children.at(-2).value, "powershell -File " + windows);
  assert.equal(tree.children.at(-1).value, windows);
  for (const ext of ["ps1", "psm1", "psd1"]) {
    assert.equal(resolvePreviewTarget(`scripts/module.${ext}`, ROOT)?.kind, "file");
  }
});

test("abbreviated file names stay literal instead of opening an unrelated file or folder picker", () => {
  const refs = [
    "..._backup_before_fix2_20261123_231614.json",
    "…_backup_before_fix2_20261123_231614.json",
    "for循环…_backup.json", ".../backup.json", "…/backup.json",
    "src/.../backup.json", "src/…/backup.json",
    String.raw`C:\ComfyUI\...\backup.json`,
  ];
  for (const ref of refs) {
    assert.equal(parseFileRef(ref), null, ref);
    assert.equal(resolvePreviewTarget(ref, ROOT), null, ref);
    assert.equal(resolvePreviewTarget(`@"${ref}"`, ROOT), null, ref);
    const text = `备份 ${ref}，请保留原文。`;
    assert.deepEqual(splitChatText(text, ROOT), [{ kind: "text", text }], ref);
    const tree = { type: "root", children: [{ type: "inlineCode", value: ref }] };
    linkifyMdastTree(tree, ROOT);
    assert.deepEqual(tree.children, [{ type: "inlineCode", value: ref }], ref);
  }
  for (const separator of ["，", ",", "；"]) {
    const mixed = splitChatText(`备份 ..._backup.json${separator}src/report.json`, ROOT);
    assert.deepEqual(mixed.filter(s => s.kind === "target").map(s => s.target.path), ["src/report.json"]);
  }
  for (const ref of ["./backup.json", "../backup.json", ".hidden.json", "backup.v2.json"]) {
    assert.equal(parseFileRef(ref), ref);
  }
  const http = "https://example.com/.../backup.json";
  assert.deepEqual(resolvePreviewTarget(http, ROOT), { kind: "url", url: http });
  assert.equal(splitChatText(http, ROOT)[0].target.url, http);
});

test("an abbreviated link label keeps its explicit complete destination", () => {
  const path = String.raw`D:\ComfyUI\workflows\for循环提示词批量出图v1_backup_before_fix2_20261123_231614.json`;
  const tree = { type: "root", children: [{
    type: "link", url: path, children: [{ type: "text", value: "..._backup.json" }],
  }] };
  linkifyMdastTree(tree, ROOT);
  assert.equal(decodeLocalFileHref(tree.children[0].url), path);
  assert.equal(tree.children[0].children[0].value, "..._backup.json");
});

test("explicit file links shorten path labels but preserve authored descriptions", () => {
  const links = [
    { type: "link", url: "src/runtime.test.ts:42", children: [{ type: "text", value: "src/runtime.test.ts:42" }] },
    { type: "link", url: "src/runtime.test.ts", children: [{ type: "inlineCode", value: "src/runtime.test.ts" }] },
    { type: "link", url: "src/runtime.test.ts", children: [{ type: "text", value: "测试报告" }] },
    { type: "link", url: "https://example.com/src/runtime.test.ts", children: [{ type: "text", value: "src/runtime.test.ts" }] },
    { type: "link", url: "src/other.test.ts", children: [{ type: "text", value: "src/runtime.test.ts" }] },
  ];
  linkifyMdastTree({ type: "root", children: links }, ROOT);
  assert.deepEqual(links.map(node => node.children[0].value), [
    "runtime.test.ts:42", "runtime.test.ts", "测试报告", "src/runtime.test.ts", "src/runtime.test.ts",
  ]);
  assert.equal(links[0].url, "src/runtime.test.ts:42");
});

test("linkifyMdastTree ignores a missing tree instead of reading type", () => {
  assert.doesNotThrow(() => linkifyMdastTree(undefined, ROOT));
  assert.doesNotThrow(() =>
    linkifyMdastTree({ type: "root", children: [undefined] }, ROOT),
  );
});

test("remarkChatFileLinks is a unified attacher, not a transformer", () => {
  const plugin = remarkChatFileLinks(ROOT);
  // unified.use(plugin) calls plugin() at freeze with no tree.
  const transformer = plugin();
  assert.equal(typeof transformer, "function");
  const tree = {
    type: "root",
    children: [
      {
        type: "paragraph",
        children: [{ type: "text", value: "See apps/desktop/src/App.tsx" }],
      },
    ],
  };
  transformer(tree);
  assert.equal(tree.children[0].children[1].type, "link");
  assert.equal(tree.children[0].children[1].url, "apps/desktop/src/App.tsx");
});

test("parseFileRef accepts unicode filenames and home paths", () => {
  assert.equal(parseFileRef("报告.pdf"), "报告.pdf");
  assert.equal(parseFileRef("docs/规范/架构.md"), "docs/规范/架构.md");
  assert.equal(parseFileRef("src/报告.ts:42"), "src/报告.ts");
  assert.equal(parseFileRef("~/Downloads/x.png"), "~/Downloads/x.png");
});

test("splitChatText linkifies workspace unicode filenames", () => {
  const segments = splitChatText("先看 报告.pdf，再看 docs/规范/架构.md", ROOT);
  assert.deepEqual(
    segments
      .filter((s) => s.kind === "target" && s.target.kind === "file")
      .map((s) => s.target.path),
    ["报告.pdf", "docs/规范/架构.md"],
  );
});

test("splitChatText resolves a unicode absolute path under the root", () => {
  const segments = splitChatText(`see ${ROOT}/src/报告.md please`, ROOT);
  assert.deepEqual(
    segments
      .filter((s) => s.kind === "target" && s.target.kind === "file")
      .map((s) => s.target.path),
    ["src/报告.md"],
  );
});

test("splitChatText leaves outside absolute and home paths as plain text", () => {
  // #235: the scanner used to drop the leading "/" (or "~") and chip the
  // suffix as a workspace-relative path that could never open.
  const outside = splitChatText(
    "see /elsewhere/a.ts and ~/Downloads/x.png here",
    ROOT,
  );
  assert.deepEqual(outside, [
    { kind: "text", text: "see /elsewhere/a.ts and ~/Downloads/x.png here" },
  ]);
});

test("splitChatText keeps unknown extensions literal", () => {
  assert.deepEqual(splitChatText("安装包.dmg 在下载目录", ROOT), [
    { kind: "text", text: "安装包.dmg 在下载目录" },
  ]);
});

test("an ascii filename followed by cjk prose still linkifies", () => {
  const segments = splitChatText("打开 App.tsx文件 看看", ROOT);
  assert.deepEqual(
    segments
      .filter((s) => s.kind === "target" && s.target.kind === "file")
      .map((s) => s.target.path),
    ["App.tsx"],
  );
});
