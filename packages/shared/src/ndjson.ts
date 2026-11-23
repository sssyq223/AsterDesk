/** The readable-stream surface needed by the stdio transport (no Node imports). */
interface NdjsonInput {
  setEncoding(encoding: "utf8"): unknown;
  on(event: "data", listener: (chunk: string) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  off(event: "data", listener: (chunk: string) => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
}

/**
 * Read LF-delimited JSON text, accepting CRLF and a final unterminated frame.
 * Unlike readline, Unicode line/paragraph separators are ordinary payload.
 * The input owns UTF-8 decoding, including characters split across byte chunks.
 */
export type NdjsonLineReader = { close: () => void };

export function readNdjsonLines(
  input: NdjsonInput,
  onLine: (line: string) => void,
  limit?: { maxCodeUnits: number; onOversize: (prefix: string) => void },
): NdjsonLineReader {
  let closed = false;
  let fragments: string[] = [];
  let length = 0;
  let discarding = false;
  const append = (fragment: string) => {
    if (discarding) return;
    if (limit && length + fragment.length > limit.maxCodeUnits) {
      // The response envelope precedes its payload. Keep just enough to
      // identify the request, and drain to LF before accepting another frame.
      const prefix: string[] = [];
      let remaining = 256;
      for (const part of fragments) {
        prefix.push(part.slice(0, remaining));
        remaining -= prefix[prefix.length - 1].length;
        if (!remaining) break;
      }
      prefix.push(fragment.slice(0, remaining));
      fragments = [];
      discarding = true;
      limit.onOversize(prefix.join(""));
      return;
    }
    length += fragment.length;
    fragments.push(fragment);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    fragments = [];
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", close);
  };
  const emit = (tail: string) => {
    append(tail);
    length = 0;
    if (discarding) {
      discarding = false;
      return;
    }
    const line = fragments.join("");
    fragments = [];
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const onData = (chunk: string) => {
    let start = 0;
    while (!closed) {
      const end = chunk.indexOf("\n", start);
      if (end === -1) {
        if (start < chunk.length) append(chunk.slice(start));
        return;
      }
      emit(chunk.slice(start, end));
      start = end + 1;
    }
  };
  const onEnd = () => {
    try {
      if (!closed && fragments.length > 0) emit("");
    } finally {
      close();
    }
  };
  input.setEncoding("utf8");
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", close);
  return { close };
}
