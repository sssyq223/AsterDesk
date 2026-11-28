import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { cookieToken, type DeviceTokenAuthenticator, type RacpServer, type ServerConnectionTransport } from "@asterdesk/racp";

type Log = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

type ActiveHttpStream = {
  streamId: string;
  deviceId: string;
  deliver: (frame: string, byteLength: number) => void;
  close: (code?: number, reason?: string) => void;
};

export type LanHttpStreamRegistryOptions = {
  server: RacpServer;
  authenticator: DeviceTokenAuthenticator;
  cookieName: string;
  maxFrameBytes: number;
  log: Log;
  heartbeatMs?: number;
};

export type LanHttpStreamRegistry = {
  handleRequest(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean>;
  closeAll(): void;
};

/** 2 KiB SSE comment preamble so iOS Safari / WebKit flushes headers and events immediately. */
const SSE_PREAMBLE = `:${" ".repeat(2048)}\n\n`;

function json(response: ServerResponse, status: number, value: unknown): void {
  response.statusCode = status;
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.setHeader("connection", "close");
  response.end(JSON.stringify(value));
}

function isSameOriginRequest(request: IncomingMessage, url: URL): boolean {
  const origin = request.headers.origin;
  if (origin !== undefined && origin !== url.origin) return false;
  const fetchSite = request.headers["sec-fetch-site"];
  if (typeof fetchSite === "string" && fetchSite === "cross-site") return false;
  return true;
}

function parseDeviceCookie(request: IncomingMessage, cookieName: string): string | null {
  try {
    return cookieToken(request.headers.cookie, cookieName);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

async function readFrameBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw Object.assign(new Error("request body too large"), { statusCode: 413 });
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > maxBytes) {
      throw Object.assign(new Error("request body too large"), { statusCode: 413 });
    }
    chunks.push(part);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function formatSseData(payload: string): string {
  const lines = payload.split(/\r?\n/);
  return `${lines.map((line) => `data: ${line}`).join("\n")}\n\n`;
}

/**
 * Same-origin HTTP streaming (SSE + POST) transport for LAN RACP clients.
 * Used as an automatic fallback when browser WebSocket handshakes stall (e.g. iOS Safari `ws://` bugs).
 */
export function createLanHttpStreamRegistry(options: LanHttpStreamRegistryOptions): LanHttpStreamRegistry {
  const streams = new Map<string, ActiveHttpStream>();
  const heartbeatMs = options.heartbeatMs ?? 15_000;

  async function handleRequest(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (request.method === "GET" && url.pathname === "/v1/racp/stream") {
      if (!isSameOriginRequest(request, url)) {
        json(response, 403, { code: "ORIGIN_NOT_ALLOWED" });
        return true;
      }
      const token = parseDeviceCookie(request, options.cookieName);
      const auth = await options.authenticator.authenticateToken(token, "racp-http-stream");
      if (auth?.kind !== "device") {
        json(response, 401, { code: "DEVICE_AUTH_REQUIRED" });
        return true;
      }
      const streamId = randomBytes(18).toString("base64url");
      const deviceId = auth.device.deviceId;
      let messageHandler: ((frame: string, byteLength: number) => void) | null = null;
      const closeHandlers = new Set<() => void>();
      let closed = false;
      const openedAt = Date.now();
      let connectionId: string | undefined;

      request.socket?.setTimeout(0);
      request.socket?.setNoDelay?.(true);
      response.statusCode = 200;
      response.setHeader("content-type", "text/event-stream; charset=utf-8");
      response.setHeader("cache-control", "no-store, no-transform");
      response.setHeader("connection", "keep-alive");
      response.setHeader("x-accel-buffering", "no");
      response.flushHeaders?.();

      const heartbeat = setInterval(() => {
        if (closed || response.writableEnded || response.destroyed) return;
        try {
          response.write(": ping\n\n");
        } catch {
          teardown();
        }
      }, heartbeatMs);
      heartbeat.unref?.();

      const teardown = (code?: number, reason?: string) => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        streams.delete(streamId);
        if (!response.writableEnded && !response.destroyed) {
          try {
            if (code !== undefined) {
              response.write(`event: close\ndata: ${JSON.stringify({ code, reason: reason ?? "" })}\n\n`);
            }
            response.end();
          } catch {
            response.destroy();
          }
        }
        options.log("info", "racp http stream closed", {
          connectionId,
          code: code ?? 1006,
          durationMs: Date.now() - openedAt,
        });
        for (const handler of closeHandlers) {
          try {
            handler();
          } catch {
            // Keep teardown resilient across handlers.
          }
        }
        closeHandlers.clear();
      };

      const transport: ServerConnectionTransport = {
        send(frame) {
          if (closed || response.writableEnded || response.destroyed) return;
          try {
            response.write(formatSseData(frame));
          } catch {
            teardown();
          }
        },
        close(code, reason) {
          teardown(code, reason);
        },
        onMessage(handler) {
          messageHandler = handler;
        },
        onClose(handler) {
          if (closed) {
            handler();
            return;
          }
          closeHandlers.add(handler);
        },
      };

      const connection = options.server.accept(auth, transport);
      if (!connection) {
        teardown(1013, "connection limit reached");
        return true;
      }
      connectionId = connection.id;
      streams.set(streamId, {
        streamId,
        deviceId,
        deliver: (frame, byteLength) => {
          if (closed) return;
          messageHandler?.(frame, byteLength);
        },
        close: (code, reason) => teardown(code, reason),
      });

      request.once("close", () => teardown());
      response.once("close", () => teardown());
      response.once("error", () => teardown());

      try {
        response.write(`${SSE_PREAMBLE}event: ready\ndata: ${JSON.stringify({ streamId })}\n\n`);
      } catch {
        teardown();
        return true;
      }
      options.log("info", "racp http stream accepted", {
        connectionId,
        subject: auth.principal.subject,
        kind: auth.kind,
      });
      return true;
    }

    const streamActionMatch = /^\/v1\/racp\/stream\/([A-Za-z0-9_-]+)\/(send|close)$/.exec(url.pathname);
    if (request.method === "POST" && streamActionMatch) {
      if (!isSameOriginRequest(request, url)) {
        json(response, 403, { code: "ORIGIN_NOT_ALLOWED" });
        return true;
      }
      const token = parseDeviceCookie(request, options.cookieName);
      const auth = await options.authenticator.authenticateToken(token, "racp-http-stream-post");
      if (auth?.kind !== "device") {
        json(response, 401, { code: "DEVICE_AUTH_REQUIRED" });
        return true;
      }
      const streamId = streamActionMatch[1]!;
      const action = streamActionMatch[2]!;
      const stream = streams.get(streamId);
      if (!stream) {
        json(response, 404, { code: "STREAM_NOT_FOUND" });
        return true;
      }
      if (stream.deviceId !== auth.device.deviceId) {
        json(response, 403, { code: "STREAM_FORBIDDEN" });
        return true;
      }
      if (action === "close") {
        stream.close(1000, "client closed");
        response.statusCode = 204;
        response.setHeader("cache-control", "no-store");
        response.end();
        return true;
      }
      try {
        const frame = await readFrameBody(request, options.maxFrameBytes);
        if (!frame) {
          json(response, 400, { code: "EMPTY_FRAME" });
          return true;
        }
        stream.deliver(frame, Buffer.byteLength(frame, "utf8"));
        response.statusCode = 204;
        response.setHeader("cache-control", "no-store");
        response.end();
      } catch (error) {
        const status = typeof (error as { statusCode?: unknown }).statusCode === "number"
          ? (error as { statusCode: number }).statusCode
          : 400;
        json(response, status, { error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    return false;
  }

  return {
    handleRequest,
    closeAll() {
      for (const stream of [...streams.values()]) {
        stream.close(1001, "server shutting down");
      }
    },
  };
}
