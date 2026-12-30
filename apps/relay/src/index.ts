import { version as appVersion } from "../../../package.json";
import { hashToken, randomToken } from "./pairing";
import { PairRoom, type RelayEnv } from "./room";
import { mobileClientHtml } from "@asterdesk/remote-web";

export { PairRoom };

const MOBILE_CLIENT = mobileClientHtml({ appVersion, subprotocol: "pi-racp.v1.jsonrpc", mode: "relay" });
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><path d="M11.5 29.5C1.4 42.8 5.7 52.6 19 54.6c14.4 2.2 35.5-8.4 39.6-20.8 3-9.1-2.5-15.7-10.5-15.5-7.6.2-17.5 4-25.3 9.1" fill="none" stroke="#171717" stroke-width="2.8" stroke-linecap="round"/><path d="M32 5c4.2 0 5.1 14.5 10.1 19.5S61 30.1 61 32s-13.9 2.5-18.9 7.5S36.2 59 32 59s-5.1-14.5-10.1-19.5S3 33.9 3 32s13.9-2.5 18.9-7.5S27.8 5 32 5Z" fill="#171717"/></svg>`;

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

function pairRoute(pathname: string): { pairId: string; action: "status" | "claim" | "connect" | "delete" } | null {
  const match = /^\/v1\/pair\/([A-Za-z0-9_-]{16,64})(?:\/(status|claim|ws))?$/.exec(pathname);
  if (!match) return null;
  const action = match[2] === "claim" ? "claim" : match[2] === "ws" ? "connect" : match[2] === "status" ? "status" : "delete";
  return { pairId: match[1]!, action };
}

async function forwardToRoom(request: Request, env: RelayEnv, pairId: string, action: string): Promise<Response> {
  const id = env.PAIR_ROOMS.idFromName(pairId);
  const stub = env.PAIR_ROOMS.get(id);
  const headers = new Headers(request.headers);
  headers.set("x-pair-id", pairId);
  const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
  return stub.fetch(new Request(`https://relay.internal/${action}`, {
    method: request.method,
    headers,
    body,
  }));
}

export default {
  async fetch(request: Request, env: RelayEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, service: "asterdesk-relay" });
    }
    if (request.method === "POST" && url.pathname === "/v1/pair/request") {
      const clientAddress = request.headers.get("cf-connecting-ip") || "unknown";
      const admitted = await forwardToRoom(new Request("https://relay.internal/admit", { method: "POST" }), env, `rate:${clientAddress}`, "admit");
      if (!admitted.ok) return admitted;
      let input: { hostPublicKey?: unknown; expiresAt?: unknown; deviceExpiresAt?: unknown };
      try {
        input = await request.json<typeof input>();
      } catch {
        return json({ error: "invalid JSON" }, 400);
      }
      if (typeof input.hostPublicKey !== "string") return json({ error: "hostPublicKey is required" }, 400);
      const pairId = randomToken(16);
      const hostToken = randomToken();
      const response = await forwardToRoom(new Request("https://relay.internal/request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          hostPublicKey: input.hostPublicKey,
          hostTokenHash: await hashToken(hostToken),
          expiresAt: input.expiresAt,
          deviceExpiresAt: input.deviceExpiresAt,
        }),
      }), env, pairId, "request");
      if (!response.ok) return response;
      const result = await response.json<Record<string, unknown>>();
      return json({ ...result, hostToken });
    }
    const route = pairRoute(url.pathname);
    if (route) {
      const expectedMethod = route.action === "claim" ? "POST" : route.action === "delete" ? "DELETE" : "GET";
      if (request.method !== expectedMethod) return json({ error: "method not allowed" }, 405);
      return forwardToRoom(request, env, route.pairId, route.action);
    }
    if (request.method === "GET" && url.pathname === "/") {
      return new Response(MOBILE_CLIENT, {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "permissions-policy": "camera=(), microphone=(), geolocation=()",
          "x-frame-options": "DENY",
          "content-security-policy": "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self' wss:; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }
    if (request.method === "GET" && url.pathname === "/favicon.ico") {
      return new Response(FAVICON, { headers: { "content-type": "image/svg+xml", "cache-control": "public, max-age=86400" } });
    }
    if (request.method === "GET" && url.pathname === "/manifest.webmanifest") {
      return new Response(JSON.stringify({ name: "AsterDesk Remote", short_name: "AsterDesk", start_url: "/", display: "standalone", background_color: "#ffffff", theme_color: "#ffffff" }), {
        headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600" },
      });
    }
    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<RelayEnv>;
