/** In-app references are scoped to the current host's session store. */
export const SESSION_LINK_SCHEME = "asterdesk";
const SESSION_ID = /^[A-Za-z0-9_-]{1,200}$/;

export type SessionLink = { sessionId: string; title: string; url: string };
export type SessionLinkSpan = SessionLink & { start: number; end: number };

export function parseSessionLink(value: string): SessionLink | null {
  if (value.length > 24_230) return null;
  // Validate the original spelling before URL normalization can erase traversal.
  const match = /^asterdesk:\/\/session\/([A-Za-z0-9_-]{1,200})(?:\?title=([^#&?\s]*))?$/.exec(value);
  if (!match || !SESSION_ID.test(match[1])) return null;
  try {
    const title = decodeURIComponent(match[2] ?? "");
    if (title.length > 2000 || /[\u0000-\u001f\u007f]/.test(title)) return null;
    return { sessionId: match[1], title: title || match[1], url: value };
  } catch {
    return null;
  }
}

export function formatSessionLink(sessionId: string, title: string): string {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) throw new Error("Invalid session ID");
  // Iterate code points so truncation never splits a surrogate pair. Replace
  // unpaired UTF-16 surrogates before URI encoding instead of throwing.
  let label = "";
  for (const char of title) {
    const safe = /^[\uD800-\uDFFF]$/.test(char) ? "�" : /[\u0000-\u001f\u007f]/.test(char) ? " " : char;
    if (label.length + safe.length > 2000) break;
    label += safe;
  }
  label = label.trim() || sessionId;
  const encoded = encodeURIComponent(label).replace(/[!'()*]/g, (char) =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  const escaped = label.replace(/[\\[\]`*_<>]/g, "\\$&");
  return `[${escaped}](asterdesk://session/${sessionId}?title=${encoded})`;
}

/** Locate references without activating Markdown code examples or images. */
export function sessionLinkSpans(text: string): SessionLinkSpan[] {
  const pattern = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]*`+)|!?\[(?:\\.|[^\]\\\n])*\]\((asterdesk:\/\/session\/[^\s()<>]+)\)|(asterdesk:\/\/session\/[^\s()<>\]`]+)/g;
  const spans: SessionLinkSpan[] = [];
  for (const match of text.matchAll(pattern)) {
    if (match[1] || match[0].startsWith("!")) continue;
    const link = parseSessionLink(match[2] ?? match[3]);
    if (link) spans.push({ ...link, start: match.index, end: match.index + match[0].length });
  }
  return spans;
}

/** Replace valid in-app session reference links with their readable titles. */
export function sessionLinkDisplayText(text: string): string {
  if (!text.includes("asterdesk://session/")) return text;
  const pattern = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`+[^`\n]*`+)|!?\[(?:\\.|[^\]\\\n])*\]\((asterdesk:\/\/session\/[^\s()<>]+)\)|(asterdesk:\/\/session\/[^\s()<>\]`]+)/g;
  return text.replace(pattern, (full, code: string | undefined, mdUrl: string | undefined, rawUrl: string | undefined) => {
    if (code || full.startsWith("!")) return full;
    const url = mdUrl ?? rawUrl ?? "";
    if (url.length > 24_230) return full;
    const match = /^asterdesk:\/\/session\/([A-Za-z0-9_-]{1,200})(?:\?title=([^#&?\s]*))?$/.exec(url);
    if (!match) return full;
    try {
      const title = decodeURIComponent(match[2] ?? "");
      if (title.length > 2000 || /[\u0000-\u001f\u007f]/.test(title)) return full;
      return title || match[1];
    } catch {
      return full;
    }
  });
}
