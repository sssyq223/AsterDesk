/**
 * Display shape for the change summaries. The transcript card shows a full
 * path; the composer popover has no room for one, so it shows the file name and
 * leans on the tooltip for the rest.
 */

/** Last path segment, for either separator. */
export function fileNameOf(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return at === -1 ? trimmed : trimmed.slice(at + 1);
}

/** Short uppercase marker for the file's kind. Text only: the palette has no
 * per-language colour tokens, so the badge stays one ink instead of inventing
 * hues the theme cannot follow. */
export function fileKindBadge(path: string): string {
  const name = fileNameOf(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  const ext = dot === -1 ? "" : name.slice(dot + 1);
  switch (ext) {
    case "tsx":
    case "jsx":
      return "TSX";
    case "ts":
    case "mts":
    case "cts":
      return "TS";
    case "js":
    case "mjs":
    case "cjs":
      return "JS";
    case "css":
    case "scss":
      return "CSS";
    case "html":
      return "HTM";
    case "json":
      return "JSN";
    case "md":
      return "MD";
    case "rs":
      return "RS";
    case "py":
      return "PY";
    case "go":
      return "GO";
    case "yml":
    case "yaml":
      return "YML";
    default:
      return ext ? ext.slice(0, 3).toUpperCase() : "TXT";
  }
}
