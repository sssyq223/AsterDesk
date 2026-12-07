import type { IncomingMessage, ServerResponse } from "node:http";
import { cookieToken, type DeviceTokenAuthenticator, type PairingRecord } from "@asterdesk/racp";
import type { LanBrowserHandoff } from "./lan-browser-handoff";

interface BrowserPageOptions {
  authenticator: DeviceTokenAuthenticator;
  handoffs: LanBrowserHandoff;
  findPairing: (hash: string) => Promise<PairingRecord | null>;
  pairBrowser: (request: IncomingMessage, hash: string, label: string) => ReturnType<DeviceTokenAuthenticator["pair"]>;
  browserLabel: (userAgent?: string) => string;
  cookieName: string;
  deviceCookie: (token: string) => string;
  html: string;
}

/** Own only top-level LAN page bootstrap; transport authorization stays unchanged. */
export function createLanBrowserPage(options: BrowserPageOptions) {
  return async (request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> => {
    if (request.method !== "GET" || url.pathname !== "/") return false;
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.setHeader("cache-control", "no-store");
    response.setHeader("referrer-policy", "no-referrer");
    let html = options.html;
    try {
      const savedToken = cookieToken(request.headers.cookie, options.cookieName);
      const saved = await options.authenticator.authenticateToken(savedToken, "mobile-page-resume");
      const authorized = saved?.kind === "device";
      if (authorized && savedToken) response.setHeader("set-cookie", options.deviceCookie(savedToken));
      const pairToken = url.searchParams.get("pair");
      const transferId = url.searchParams.get("handoff");
      let invitationHash: string | null = null;
      if (pairToken) {
        const invitation = await options.authenticator.authenticateToken(pairToken, "pairing-http");
        if (invitation?.kind === "pairing") invitationHash = invitation.tokenHash;
      } else if (transferId && !authorized) {
        // An already paired scanner must not consume Safari's one-use transfer.
        invitationHash = options.handoffs.take(transferId);
      }
      if (invitationHash) {
        // Parent record and regular pair() both enforce revocation/expiry and roles.
        const invitation = await options.findPairing(invitationHash);
        if (invitation && (!invitation.expiresAt || Date.parse(invitation.expiresAt) > Date.now())) {
          if (!authorized) {
            const paired = await options.pairBrowser(request, invitationHash, options.browserLabel(request.headers["user-agent"]));
            await new Promise<void>((resolve) => setImmediate(resolve));
            response.setHeader("set-cookie", options.deviceCookie(paired.token));
          }
          if (pairToken) {
            const transfer = options.handoffs.issue(invitationHash, invitation.expiresAt);
            html = html.replace("<head>", `<head><meta name="asterdesk-browser-handoff" content="${transfer.id}" data-expires-at="${transfer.expiresAt}">`);
          }
        }
      }
      // Invalid/expired URLs open recovery without issuing credentials. A transfer
      // recipient receives no new transfer, preventing an indefinite chain.
      response.statusCode = 200;
      response.end(html);
    } catch (error) {
      response.statusCode = 400;
      response.setHeader("content-type", "text/plain; charset=utf-8");
      response.end(error instanceof Error ? error.message : String(error));
    }
    return true;
  };
}
