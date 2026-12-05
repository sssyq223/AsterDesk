import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseAllowedExternalUrl } from "./safe-open-external";

export type BrowserFileRoot = {
  path: string;
  /** Session scratch must keep its exact location under the host data directory. */
  anchor?: string;
  /** A project root overlapping app data cannot grant other sessions' scratch. */
  exclude?: string;
};

type FileTarget = { kind: "file"; path: string; url: string };
type BrowserTarget = FileTarget | { kind: "web"; url: string };

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const FILE_SCHEME = /^file:/i;
const DRIVE_PATH = /^[a-z]:/i;
const HOST_PORT = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]+|\[[a-f0-9:]+\]):\d+(?:[/?#]|$)/i;
const HTML_ENDING = /\.html?(?:[?#].*)?$/i;

function within(root: string, candidate: string): boolean {
  const tail = relative(root, candidate);
  return !isAbsolute(tail) && tail !== ".." && !tail.startsWith(`..${sep}`);
}

// realpath returns physical component spelling. win32.relative folds all
// components, but NTFS can host two case-distinct directories on one volume.
function casePreservingPath(path: string): string {
  const absolute = resolve(path);
  return sep === "\\" ? absolute.replace(/^[a-z]:/i, (drive) => drive.toUpperCase()) : absolute;
}

export function isSameBrowserPath(left: string, right: string): boolean {
  return casePreservingPath(left) === casePreservingPath(right);
}

function withinCanonicalRoot(root: string, candidate: string): boolean {
  const base = casePreservingPath(root);
  const path = casePreservingPath(candidate);
  return path === base || path.startsWith(base.endsWith(sep) ? base : base + sep);
}

function isContainedFile(path: string, root: BrowserFileRoot): boolean {
  if (!isAbsolute(root.path) || !within(root.path, path) ||
      (root.exclude && within(root.exclude, path))) return false;
  try {
    const canonicalRoot = realpathSync.native(root.path);
    if (root.anchor) {
      const anchor = root.anchor;
      if (!within(anchor, root.path) ||
          !isSameBrowserPath(join(realpathSync.native(anchor), relative(anchor, root.path)), canonicalRoot)) {
        return false;
      }
    }
    const canonicalPath = realpathSync.native(path);
    if (!withinCanonicalRoot(canonicalRoot, canonicalPath)) return false;
    if (root.exclude) {
      try {
        if (withinCanonicalRoot(realpathSync.native(root.exclude), canonicalPath)) return false;
      } catch (error) {
        // The scratch directory is created lazily. Other resolution failures
        // must not turn the reserved subtree into an ordinary project folder.
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    }
    return statSync(canonicalPath).isFile();
  } catch {
    return false;
  }
}

/** Resolve against one configured root at a time, in order. Keep the lexical
 *  URL so a root alias and relative sibling links still work, after checking
 *  both lexical and physical containment against that same root. */
export function resolveLocalFile(raw: string, roots: readonly BrowserFileRoot[]): FileTarget | null {
  const input = raw.trim();
  if (!input) return null;
  let originalUrl: URL | undefined;
  let path = input;
  if (FILE_SCHEME.test(input)) {
    try {
      originalUrl = new URL(input);
      path = fileURLToPath(originalUrl);
    } catch {
      return null;
    }
  } else if (!isAbsolute(path) && SCHEME.test(path)) {
    return null;
  }
  for (const root of roots) {
    const candidate = isAbsolute(path) ? resolve(path) : resolve(root.path, path);
    if (!isContainedFile(candidate, root)) continue;
    const url = pathToFileURL(candidate);
    if (originalUrl) {
      url.search = originalUrl.search;
      url.hash = originalUrl.hash;
    }
    return { kind: "file", path: candidate, url: url.href };
  }
  return null;
}

export function isAllowedBrowserFileUrl(url: string, roots: readonly BrowserFileRoot[]): boolean {
  return FILE_SCHEME.test(url) && resolveLocalFile(url, roots) !== null;
}

export function resolveBrowserTarget(raw: string, roots: readonly BrowserFileRoot[]): BrowserTarget | null {
  const input = raw.trim();
  if (!input) return null;
  if (/^https?:\/\//i.test(input)) {
    const url = parseAllowedExternalUrl(input);
    return url ? { kind: "web", url } : null;
  }
  if (FILE_SCHEME.test(input) || isAbsolute(input) || DRIVE_PATH.test(input) ||
      input.includes("\\") || /^\.{1,2}(?:\/|$)/.test(input)) {
    return resolveLocalFile(input, roots);
  }
  const hostPort = HOST_PORT.test(input);
  if (!hostPort && !SCHEME.test(input)) {
    const local = resolveLocalFile(input, roots);
    if (local) return local;
    // A scheme-less HTML path is ambiguous even with a dotted first segment.
    // Use an explicit HTTP(S) URL (or host:port) to request the web resource.
    if (HTML_ENDING.test(input)) return null;
  }
  const url = parseAllowedExternalUrl(hostPort || !SCHEME.test(input) ? `http://${input}` : input);
  return url && /^https?:/i.test(url) ? { kind: "web", url } : null;
}
