import type { OAuthModelOption } from "./oauth.ts";

const baseUrl = "https://chatgpt.com/backend-api";
const endpoint = baseUrl + "/codex/models?client_version=0.177.1";

function accountId(token: string): string | undefined {
  const part = token.split(".")[1];
  if (!part || part.length > 65536) return;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    const id = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof id === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) return id;
  } catch { /* Opaque tokens can still use the bundled catalog. */ }
}

async function discover(token: string, id: string, signal: AbortSignal) {
  const response = await fetch(endpoint, {
    redirect: "error", signal,
    headers: { Authorization: "Bearer " + token, "chatgpt-account-id": id, originator: "pi" },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("Model discovery unavailable");
  }
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("models" in body) || !Array.isArray(body.models))
    throw new Error("Invalid catalog");
  const ids = new Set<string>();
  for (const entry of body.models) {
    if (!entry || typeof entry !== "object" || ["hide", "hidden"].includes(entry.visibility)) continue;
    const slug = entry.slug ?? entry.id;
    if (typeof slug === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(slug)) ids.add(slug);
  }
  if (!ids.size) throw new Error("No usable IDs");
  // Only identifiers cross the discovery boundary. Never trust remote URLs or headers.
  return Array.from(ids, modelId => ({ modelId, baseUrl, apiStyle: "openai_codex_responses" }));
}

/** One instance per OAuth row. No credentials or catalogs are persisted. */
export class CodexCatalog {
  private id?: string;
  private cached?: OAuthModelOption[];
  private pending?: Promise<OAuthModelOption[] | undefined>;
  private readonly lifetime = new AbortController();

  dispose() {
    this.lifetime.abort();
    this.cached = undefined;
  }

  async resolve(token: string, refresh: boolean, unavailable: () => void) {
    const id = accountId(token);
    if (!id || this.lifetime.signal.aborted) return;
    if (this.id !== id) {
      this.id = id;
      this.cached = this.pending = undefined;
    }
    if (!refresh && this.cached) return this.cached;
    if (this.pending) return this.pending;
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(5000)]);
    const request = discover(token, id, signal).then(options => {
      if (this.pending !== request || signal.aborted) return;
      this.cached = options;
      return options;
    }).catch(() => {
      if (this.pending !== request || this.lifetime.signal.aborted) return;
      unavailable();
      return this.cached;
    }).finally(() => {
      if (this.pending === request) this.pending = undefined;
    });
    this.pending = request;
    return request;
  }
}
