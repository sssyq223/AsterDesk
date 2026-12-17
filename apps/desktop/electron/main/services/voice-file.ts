import type { SpeechService } from "./speech-service";

/** Only persisted send_voice identities can resolve to media, never arbitrary paths. */
export function createVoiceFileHandler(speech: Pick<SpeechService, "readVoiceMessage">) {
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/").slice(1).map(decodeURIComponent);
      if (url.protocol !== "app-file:" || url.host !== "voice" || url.username || url.password || url.search || url.hash ||
          parts.length !== 2 || parts.some(part => !part || part.length > 256 || /[\\/\0]/.test(part)) ||
          !["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 400 });
      const { bytes, mimeType } = await speech.readVoiceMessage({ sessionId: parts[0], messageId: parts[1] });
      const headers = new Headers({ "Content-Type": mimeType, "Accept-Ranges": "bytes", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      let start = 0, end = bytes.byteLength - 1, status = 200;
      const range = request.headers.get("range");
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        if (!match || (!match[1] && !match[2])) return new Response(null, { status: 416 });
        start = match[1] ? Number(match[1]) : Math.max(0, bytes.byteLength - Number(match[2]));
        end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= bytes.byteLength) {
          headers.set("Content-Range", `bytes */${bytes.byteLength}`);
          return new Response(null, { status: 416, headers });
        }
        status = 206;
        headers.set("Content-Range", `bytes ${start}-${end}/${bytes.byteLength}`);
      }
      headers.set("Content-Length", String(Math.max(0, end - start + 1)));
      return new Response(request.method === "HEAD" ? null : bytes.slice(start, end + 1), { status, headers });
    } catch { return new Response(null, { status: 404 }); }
  };
}
