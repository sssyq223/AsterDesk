import { parseSessionLink } from "@asterdesk/shared";

/**
 * Detection and resolution of file/URL references in chat content so the
 * transcript can preview them: HTML in the work-panel browser, other files
 * with the OS default handler, URLs in the embedded browser.
 *
 * Markdown auto-linking requires a path separator or an explicit `@ref`.
 * A filename alone has no location and stays literal instead of being bound
 * to the current workspace. Explicit `@path` tokens from the
 * composer (D124 / D320) are accepted even when quoted or absolute.
 *
 * Path tokens recognize Unicode letters and digits, so non-ASCII filenames
 * (CJK above all) link exactly like ASCII ones. Absolute and `~/` tokens are
 * captured whole and then resolved by the same workspace rules: a path under
 * the root resolves normally, and one outside it — or any home path — stays
 * plain text instead of rendering a chip that could never open. Links still
 * cannot escape the workspace (D322).
 *
 * Relative paths are workspace-rooted unless they start with `./` or `../`,
 * in which case they resolve against an optional markdown-file directory and
 * still cannot escape the workspace (D322).
 */

const KNOWN_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "css", "scss", "less",
  "html", "htm", "md", "mdx", "txt", "rs", "py", "go", "rb", "sh", "zsh",
  "bash", "yml", "yaml", "toml", "sql", "swift", "kt", "java", "c", "h",
  "cpp", "hpp", "cs", "php", "vue", "svelte", "xml", "ini", "cfg", "conf",
  "env", "lock", "svg", "png", "jpg", "jpeg", "gif", "webp", "ico", "pdf",
  "csv", "tsv", "log", "ps1", "psm1", "psd1",
]);

const KNOWN_BARE_NAMES = new Set([
  "Makefile",
  "Dockerfile",
  "LICENSE",
  "README",
  "CHANGELOG",
]);

// Accepts both separators and a drive prefix: a Windows path arrives as
// `C:\Users\me\x.cmd`, and rejecting it here dropped the token before the
// resolver could keep it.
const FILE_TOKEN_RE =
  /^(?:[A-Za-z]:)?(?:~[\\/]|[\\/])?(?:\.{1,2}[\\/])?[\p{L}\p{N}_@+.-]+(?:[\\/][\p{L}\p{N}_@+.-]+)*(?::\d+(?:-\d+)?(?::\d+)?)?$/u;

const AT_QUOTED_RE = /^@"([^"\n]+)"$/;
const AT_UNQUOTED_RE = /^@(\/?[^\s]+)$/;

export function isHttpUrl(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

export function isHtmlFilePath(path: string): boolean {
  return /\.html?$/i.test(path);
}

function stripLineRef(path: string): string {
  return path.replace(/:\d+(?:-\d+)?(?::\d+)?$/, "");
}

function leafName(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || path;
}

function isLikelyFilePath(path: string): boolean {
  // Ellipses in prose abbreviate a name; they are not evidence of a file target.
  if (/(?:\.{3,}|…)/u.test(path)) return false;
  // A Windows path arrives with `\`, so the leaf and the "has a separator"
  // test both have to read either separator; otherwise `C:\...\x.cmd` looked
  // like a single bare name and failed the extension allowlist.
  const normalized = path.replaceAll("\\", "/");
  const base = normalized.split("/").pop() ?? "";
  const dotIndex = base.lastIndexOf(".");
  const ext = dotIndex > 0 ? base.slice(dotIndex + 1).toLowerCase() : "";
  if (normalized.includes("/")) {
    if (ext && ext.length <= 8) return true;
    if (KNOWN_BARE_NAMES.has(base)) return true;
    return false;
  }
  if (KNOWN_BARE_NAMES.has(base)) return true;
  return KNOWN_EXTS.has(ext);
}

/**
 * Returns the cleaned path when `text` plausibly names a file (trailing
 * `:line[:col]` refs are stripped), otherwise null. A leading `@` — the
 * composer's file-reference sigil (D124) — is accepted and stripped so
 * `@src/a.ts` previews like `src/a.ts`.
 */
export function parseFileRef(text: string): string | null {
  let raw = text.trim();
  if (!raw || raw.length > 512) return null;
  if (raw.startsWith("@")) raw = raw.slice(1);
  if (!raw || !FILE_TOKEN_RE.test(raw)) return null;
  const path = stripLineRef(raw);
  return isLikelyFilePath(path) ? path : null;
}

/**
 * Unwrap a composer-serialized `@path` / `@"path with spaces"` token into the
 * canonical path. Quoted paths keep interior whitespace; unquoted tokens stop
 * at whitespace. Returns null when the token is not an `@` file reference.
 */
export function unwrapAtFileRef(text: string): string | null {
  const raw = text.trim();
  if (!raw || raw.length > 512) return null;
  const quoted = raw.match(AT_QUOTED_RE);
  if (quoted) {
    const path = stripLineRef(quoted[1]);
    return path && isLikelyFilePath(path) ? path : null;
  }
  const unquoted = raw.match(AT_UNQUOTED_RE);
  if (unquoted) {
    const path = stripLineRef(unquoted[1]);
    return path && isLikelyFilePath(path) ? path : null;
  }
  return null;
}

/** Parent directory of a workspace-relative (or POSIX) file path. */
export function fileDirOf(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/, "");
  const index = normalized.lastIndexOf("/");
  return index <= 0 ? "" : normalized.slice(0, index);
}

export function safeDecodeUri(value: string): string {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

/* ---------- local file link destinations ---------- */

/**
 * Scheme that carries a real filesystem path through markdown rendering.
 *
 * A destination written the way an assistant actually writes one —
 * `[打开清理脚本](C:\Users\me\scratch\Reset-Assistant.cmd)` — never reaches the
 * anchor component as typed. micromark percent-encodes the backslashes and eats
 * `\.` as an escape, `react-markdown`'s default URL transform blanks every
 * destination whose scheme is not http(s)/irc/mailto/xmpp, and
 * `rehype-sanitize` then drops the `href` attribute entirely. What is left is
 * underlined text that cannot be clicked, shows no path on hover, and has no
 * context menu — a link in appearance only.
 *
 * A local path therefore travels under this one internal scheme: the remark
 * pass below rewrites the destination before the URL transform and the
 * sanitizer see it, both allow exactly this scheme, and the anchor decodes it
 * back into the path it asks the host to open. Containment is not decided here:
 * the main process resolves the path against the project, the session scratch
 * store, and the attachment store, and refuses anything outside them.
 */
export const LOCAL_FILE_HREF_SCHEME = "asterdesk-file";

const LOCAL_FILE_HREF_PREFIX = `${LOCAL_FILE_HREF_SCHEME}:`;

/** Protocols a chat link may carry: react-markdown's list plus our own scheme. */
const CHAT_SAFE_PROTOCOL_RE = new RegExp(
  `^(https?|ircs?|mailto|xmpp|${LOCAL_FILE_HREF_SCHEME})$`,
  "i",
);

function safeDecodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Wrap a filesystem path so it survives the URL transform and the sanitizer. */
export function encodeLocalFileHref(path: string): string {
  return `${LOCAL_FILE_HREF_PREFIX}${encodeURIComponent(path)}`;
}

/** Recover the filesystem path from an encoded href, or null. */
export function decodeLocalFileHref(href?: string | null): string | null {
  if (typeof href !== "string") return null;
  if (href.length <= LOCAL_FILE_HREF_PREFIX.length) return null;
  if (!href.toLowerCase().startsWith(LOCAL_FILE_HREF_PREFIX)) return null;
  return safeDecodeComponent(href.slice(LOCAL_FILE_HREF_PREFIX.length)) || null;
}

/**
 * Windows drive (`C:\dir`, `C:/dir`) or UNC (`\\server\share`) absolute path.
 *
 * POSIX absolutes are deliberately excluded: `/assets/logo.png` already reads as
 * a workspace-rooted URL, and treating it as a disk path would break the app's
 * own relative links.
 */
export function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value);
}

/** `file:///C:/dir/a.cmd` → `C:/dir/a.cmd`; null for any other URL. */
export function fileUrlToLocalPath(href: string): string | null {
  if (!/^file:\/\//i.test(href)) return null;
  let rest = href.slice("file://".length);
  const cut = rest.search(/[?#]/);
  if (cut >= 0) rest = rest.slice(0, cut);
  if (!rest.startsWith("/")) {
    const slash = rest.indexOf("/");
    if (slash < 0) return null;
    const host = rest.slice(0, slash).toLowerCase();
    if (host && host !== "localhost") return null;
    rest = rest.slice(slash);
  }
  let path = safeDecodeComponent(rest);
  if (/^\/[A-Za-z]:[\\/]/.test(path)) path = path.slice(1);
  return path || null;
}

/**
 * Read one markdown destination as a local Windows path, or null. `<...>` is
 * unwrapped, `file://` URLs are converted, and home paths are refused because
 * the host never expands `~`.
 */
export function localPathFromLinkDestination(raw: string): string | null {
  let value = String(raw ?? "").trim();
  if (!value) return null;
  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1).trim();
  }
  const fromUrl = fileUrlToLocalPath(value);
  if (fromUrl) return isWindowsAbsolutePath(fromUrl) ? fromUrl : null;
  if (value.startsWith("~")) return null;
  return isWindowsAbsolutePath(value) ? value : null;
}

/**
 * The destination exactly as the author typed it.
 *
 * micromark has already percent-encoded `\` to `%5C` and applied backslash
 * escapes (`\.` → `.`) by the time the mdast node exists, so a real Windows
 * path can only be read back from the source span. Reference-style links carry
 * no inline destination and fall back to the parsed URL.
 */
function rawLinkDestination(node: MdastNode, source?: string): string | null {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (!source || typeof start !== "number" || typeof end !== "number") {
    return null;
  }
  if (end <= start || end > source.length) return null;
  const span = source.slice(start, end);
  if (node.type === "definition") {
    return span.replace(/^\s*\[[^\]]+\]:\s*/, "")
      .replace(/\s+(?:"[^"]*"|'[^']*'|\([^()]*\))\s*$/, "").trim();
  }
  const open = span.indexOf("](");
  if (open < 0) return null;
  const body = span.slice(open + 2);
  const close = body.lastIndexOf(")");
  if (close < 0) return null;
  // An optional `"title"` follows the destination.
  return body
    .slice(0, close)
    .replace(/\s+(?:"[^"]*"|'[^']*'|\([^()]*\))\s*$/, "")
    .trim();
}

/** Point an existing link node at the internal scheme when it names a disk path. */
function encodeLocalLinkNode(node: MdastNode, source?: string): void {
  if (typeof node.url !== "string" || !node.url) return;
  if (decodeLocalFileHref(node.url)) return;
  const path = localPathFromLinkDestination(
    rawLinkDestination(node, source) ?? node.url,
  );
  if (!path) return;
  node.url = encodeLocalFileHref(path);
}

/** Absolute-looking path for a link tooltip: the disk path, or root plus rel. */
export function displayPathFor(target: string, root?: string | null): string {
  if (!root) return target;
  const separator = root.includes("\\") ? "\\" : "/";
  const trimmedRoot = root.replace(/[\\/]+$/, "");
  return `${trimmedRoot}${separator}${target.replace(/[\\/]+/g, separator)}`;
}

/**
 * URL transform for the transcript renderer: react-markdown's own rule — keep
 * relative destinations and the schemes it trusts, blank everything else — plus
 * the one internal scheme this module encodes local paths into. Without it the
 * default transform empties every local path before sanitizing, which is what
 * made those links inert.
 */
export function chatUrlTransform(value: string): string {
  if (parseSessionLink(value)) return value;
  const url = String(value ?? "");
  const colon = url.indexOf(":");
  if (colon < 0) return url;
  const slash = url.indexOf("/");
  if (slash >= 0 && colon > slash) return url;
  const questionMark = url.indexOf("?");
  if (questionMark >= 0 && colon > questionMark) return url;
  const numberSign = url.indexOf("#");
  if (numberSign >= 0 && colon > numberSign) return url;
  return CHAT_SAFE_PROTOCOL_RE.test(url.slice(0, colon)) ? url : "";
}

function isDotRelative(path: string): boolean {
  return (
    path === "." ||
    path === ".." ||
    path.startsWith("./") ||
    path.startsWith("../")
  );
}

/** Collapse `.` / `..` and reject any walk that leaves the workspace. */
function normalizeWorkspaceRel(path: string): string | null {
  const segments: string[] = [];
  for (const segment of path.replaceAll("\\", "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join("/") : null;
}

/**
 * Map a chat-mentioned path onto a workspace-relative path accepted by the
 * fs panel IPC. Absolute paths must live under the workspace root.
 * Unprefixed relative paths are workspace-rooted. `./` and `../` resolve
 * against `baseDir` (the viewed markdown file's directory) when provided,
 * otherwise against the workspace root. `~`, parent escapes, and paths
 * outside the root return null.
 */
export function toWorkspaceRel(
  path: string,
  root?: string | null,
  baseDir?: string | null,
): string | null {
  if (!path || path.startsWith("~")) return null;
  const normalizedPath = path.replaceAll("\\", "/");
  const windowsAbsolute = /^[A-Za-z]:\//.test(normalizedPath) || normalizedPath.startsWith("//");
  if (windowsAbsolute) {
    if (!root) return null;
    const cleanRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
    const comparePath = normalizedPath.toLowerCase();
    const compareRoot = cleanRoot.toLowerCase();
    if (comparePath === compareRoot || !comparePath.startsWith(`${compareRoot}/`)) return null;
    return normalizeWorkspaceRel(normalizedPath.slice(cleanRoot.length + 1));
  }

  let rel: string;
  if (normalizedPath.startsWith("/")) {
    if (!root) return null;
    const cleanRoot = root.replaceAll("\\", "/").replace(/\/+$/, "");
    if (normalizedPath === cleanRoot) return null;
    if (!normalizedPath.startsWith(cleanRoot + "/")) return null;
    rel = normalizedPath.slice(cleanRoot.length + 1);
  } else if (isDotRelative(normalizedPath)) {
    const base = (baseDir ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
    rel = base ? `${base}/${normalizedPath}` : normalizedPath;
  } else {
    rel = normalizedPath;
  }
  return normalizeWorkspaceRel(rel);
}

export type ChatPreviewTarget =
  | { kind: "file"; path: string }
  | { kind: "url"; url: string };

/** Resolve one raw chat token into a previewable target, or null. */
export function resolvePreviewTarget(
  text: string,
  root?: string | null,
  baseDir?: string | null,
): ChatPreviewTarget | null {
  const trimmed = text.trim();
  if (isHttpUrl(trimmed)) return { kind: "url", url: trimmed };
  const at = unwrapAtFileRef(trimmed);
  if (at) {
    // Scratch/attachment @refs stay absolute so fs/open can contain them.
    if (at.startsWith("/")) return { kind: "file", path: at };
    const rel = toWorkspaceRel(at, root, baseDir);
    return rel ? { kind: "file", path: rel } : null;
  }
  const file = parseFileRef(trimmed);
  if (!file) return null;
  // Prefer the workspace-relative form so the work-panel preview can still
  // open files that live under the root. Only a drive path that falls outside
  // it survives as an absolute local path, which the OS handler can open and
  // the renderer turns into the internal file scheme.
  const rel = toWorkspaceRel(file, root, baseDir);
  if (rel) return { kind: "file", path: rel };
  if (isWindowsAbsolutePath(file)) return { kind: "file", path: file };
  return null;
}

/** Resolve an automatic reference without guessing a bare filename's directory. */
export function resolveAutoPreviewTarget(
  text: string,
  root?: string | null,
  baseDir?: string | null,
): ChatPreviewTarget | null {
  const target = resolvePreviewTarget(text, root, baseDir);
  if (target?.kind === "file" && !unwrapAtFileRef(text) && !/[\\/]/.test(text)) {
    return null;
  }
  return target;
}

/** Tool-call args → preview target (Read/Write/Edit paths, fetch URLs). */
export function getToolPreviewTarget(
  args: unknown,
  root?: string | null,
): ChatPreviewTarget | null {
  if (!args || typeof args !== "object") return null;
  const record = args as Record<string, unknown>;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      const rel = toWorkspaceRel(value.trim(), root);
      if (rel) return { kind: "file", path: rel };
      return null;
    }
  }
  const url = record["url"];
  if (typeof url === "string" && isHttpUrl(url)) {
    return { kind: "url", url: url.trim() };
  }
  return null;
}

export type ChatTextSegment =
  | { kind: "text"; text: string }
  | {
      kind: "target";
      text: string;
      /** Compact leaf label for file chips; the raw token for URLs. */
      label: string;
      target: ChatPreviewTarget;
    };

// Unicode-aware scan (#235). `~`- and `/`-prefixed paths are captured whole
// so the resolver sees the real anchor: under-root absolutes resolve, while
// outside absolutes and home paths fail resolution and stay plain text
// instead of chipping a suffix that could never open. The extension tail
// uses `(?![A-Za-z0-9_])` rather than `\b`: in unicode mode `\b` treats CJK
// letters as word characters, which would stop `App.tsx文件` from linking.
//
// A drive-qualified path is scanned first because it is the one shape whose
// separator is `\`, which none of the other alternatives accept: without it
// `C:\Users\me\x.cmd` was chopped to the bare `x.cmd` tail, and that tail only
// resolved when the same leaf happened to sit under the workspace root. The
// run stops at whitespace, quotes, and the punctuation that ends a sentence,
// and a trailing dot is trimmed below so `...done.` keeps its period.
// A URL run stops at CJK punctuation and fullwidth forms, not only at ASCII
// whitespace and quotes. Without that a Chinese sentence written straight
// after a link (`https://…/3273214，看看这个`) became one href, so the whole
// tail carried the link's hover underline and the URL itself was wrong. CJK
// letters stay allowed so a raw Chinese path can still be one URL.
const SCAN_RE =
  /@"[^"\n]+"|@[^\s]+|https?:\/\/[^\s<>"'()[\]{}\u3000-\u303f\uff00-\uffef\u2010-\u2015\u2018-\u201d\u2026]+|[A-Za-z]:[\\/][^\s<>"'|?*]+|(?:~\/)?\/?\.{1,2}\/(?:[\p{L}\p{N}_@+.-]+\/)*[\p{L}\p{N}_@+.-]+(?::\d+(?:-\d+)?(?::\d+)?)?|(?:~\/)?\/?(?:[\p{L}\p{N}_@+.-]+\/)+[\p{L}\p{N}_@+.-]+(?::\d+(?:-\d+)?(?::\d+)?)?|[\p{L}\p{N}_@+-][\p{L}\p{N}_@+.-]*\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9_])/gu;

/**
 * Split plain chat text (user messages) into literal runs and previewable
 * references. Unresolvable candidates stay literal text. File targets carry a
 * leaf-name `label` so the transcript can render composer-like chips (D320).
 */
export function splitChatText(
  text: string,
  root?: string | null,
  baseDir?: string | null,
  options: { requirePath?: boolean } = {},
): ChatTextSegment[] {
  const resolveToken = options.requirePath ? resolveAutoPreviewTarget : resolvePreviewTarget;
  const segments: ChatTextSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(SCAN_RE)) {
    const raw = match[0];
    const start = match.index ?? 0;
    // A scan can start after an ellipsis or inside its remaining path tail.
    // Keep that entire abbreviated token literal rather than linking a suffix.
    const prefix = text.slice(Math.max(0, start - 512), start).match(/[^\s<>"'()[\]{}，。；：！？、,;!?]*$/u)?.[0] ?? "";
    if (!isHttpUrl(raw) && /(?:\.{3,}|…)/u.test(prefix + raw)) continue;
    // A path ends a sentence as often as not (`...\Reset-Assistant.cmd.`), and
    // the scan is greedy, so the period lands inside the token and the whole
    // reference then fails to resolve. Retry once without the punctuation and
    // leave it behind as literal text.
    let token = raw;
    let target = resolveToken(token, root, baseDir);
    // Sentence punctuation is never part of the target. A path fails to resolve
    // with it, and a URL keeps resolving with anything appended, so the URL
    // case needs the same trim or `https://x.com,` underlines the comma.
    while (
      token.length > 1 &&
      /[.,;:!?。，；：！？、]$/.test(token) &&
      (!target || target.kind === "url")
    ) {
      token = token.slice(0, -1);
      target = resolveToken(token, root, baseDir);
    }
    if (!target) continue;
    if (start > last) segments.push({ kind: "text", text: text.slice(last, start) });
    const label =
      target.kind === "file" ? leafName(target.path) : token;
    segments.push({ kind: "target", text: token, label, target });
    last = start + token.length;
  }
  if (segments.length === 0) return [{ kind: "text", text }];
  if (last < text.length) segments.push({ kind: "text", text: text.slice(last) });
  return segments;
}

/** Minimal mdast node the markdown rewriter understands. */
export type MdastNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
  /** Source span, used to read a destination before markdown escapes it. */
  position?: {
    start?: { offset?: number | null };
    end?: { offset?: number | null };
  };
};

const SKIP_MDAST = new Set([
  "code",
  // `inlineCode` is handled explicitly: a bare path in backticks is a file
  // reference, while anything else keeps its code styling untouched.
  "link",
  "image",
  "definition",
  "html",
]);

/**
 * Turn bare file/URL tokens in markdown phrasing into link nodes so the
 * existing markdown Anchor handler can preview them. Skips fenced code,
 * inline code, and existing links/images — except that a link/image whose
 * destination names a real disk path is pointed at the internal file scheme,
 * the only shape that survives the URL transform and the sanitizer.
 */
export function linkifyMdastTree(
  tree: MdastNode | null | undefined,
  root?: string | null,
  baseDir?: string | null,
  source?: string,
): void {
  walk(tree, false);

  function compactLabel(value: string): string {
    const normalized = value.replaceAll("\\", "/");
    return normalized.slice(normalized.lastIndexOf("/") + 1);
  }

  function compactExplicitLabel(node: MdastNode): void {
    if (node.children?.length !== 1) return;
    const label = node.children[0];
    if ((label.type !== "text" && label.type !== "inlineCode") || !label.value) return;
    const destination = decodeLocalFileHref(node.url) ?? node.url;
    const target = destination ? resolvePreviewTarget(destination, root, baseDir) : null;
    const labelTarget = resolvePreviewTarget(label.value, root, baseDir);
    if (target?.kind === "file" && labelTarget?.kind === "file" &&
      target.path.replaceAll("\\", "/") === labelTarget.path.replaceAll("\\", "/")) {
      label.value = compactLabel(label.value);
    }
  }

  function walk(node: MdastNode | null | undefined, skip: boolean) {
    if (!node || typeof node.type !== "string") return;
    const nextSkip = skip || SKIP_MDAST.has(node.type);
    if (!node.children) return;
    const next: MdastNode[] = [];
    for (const child of node.children) {
      if (!child || typeof child.type !== "string") continue;
      if (child.type === "link" || child.type === "image" || child.type === "definition") {
        if (!parseSessionLink(child.url ?? "")) encodeLocalLinkNode(child, source);
        if (!nextSkip && child.type === "link") compactExplicitLabel(child);
      }
      // Inline code that holds nothing but a path is a file reference, not
      // code: assistants wrap paths in backticks to keep them intact, and the
      // reader still expects to open them. The code node is wrapped rather than
      // replaced, so the path keeps its code styling and its source span (the
      // transcript search locates hits on those offsets). Only an exact
      // single-token value converts, so real snippets are untouched.
      if (!nextSkip && child.type === "inlineCode" && typeof child.value === "string") {
        const code = child.value.trim();
        if (code && !/\s/.test(code)) {
          const target = resolveAutoPreviewTarget(code, root, baseDir);
          if (target) {
            next.push({ type: "link", url: hrefForTarget(target), children: [
              target.kind === "file" ? { ...child, value: compactLabel(code) } : child,
            ] });
            continue;
          }
        }
      }
      if (!nextSkip && child.type === "text" && typeof child.value === "string") {
        const segments = splitChatText(child.value, root, baseDir, { requirePath: true });
        if (segments.length === 1 && segments[0].kind === "text") {
          next.push(child);
          continue;
        }
        for (const segment of segments) {
          if (segment.kind === "text") {
            next.push({ type: "text", value: segment.text });
            continue;
          }
          next.push({
            type: "link",
            url: hrefForTarget(segment.target),
            children: [{ type: "text", value: segment.target.kind === "file" ? compactLabel(segment.text) : segment.text }],
          });
        }
        continue;
      }
      walk(child, nextSkip);
      next.push(child);
    }
    node.children = next;
  }
}

/** Destination for a linkified token, encoded when it is a disk path. */
function hrefForTarget(target: ChatPreviewTarget): string {
  if (target.kind === "url") return target.url;
  return isWindowsAbsolutePath(target.path)
    ? encodeLocalFileHref(target.path)
    : target.path;
}

/**
 * unified attacher for the chat file-link pass. `ReactMarkdown` / unified
 * call the plugin with options at freeze time and expect a transformer
 * back; returning the transformer itself makes unified invoke it with
 * `tree === undefined` and crash on `tree.type` when a session paints.
 */
export function remarkChatFileLinks(
  root?: string | null,
  baseDir?: string | null,
) {
  return function remarkChatFileLinksPlugin() {
    return (tree: MdastNode, file?: { value?: unknown }) => {
      const source = typeof file?.value === "string" ? file.value : undefined;
      linkifyMdastTree(tree, root, baseDir, source);
    };
  };
}
