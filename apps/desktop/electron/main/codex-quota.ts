/**
 * Codex/ChatGPT subscription quota lookup.
 *
 * The endpoint is vendor-owned and returns already-aggregated rate-limit
 * windows. Only non-secret counts and timestamps cross this boundary; access
 * tokens and account ids stay in the Electron main process.
 */

import type { OAuthQuotaWindow } from "@asterdesk/shared";

export const CODEX_QUOTA_VENDOR_ID = "openai-codex";
export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

type QuotaWindowInput = {
  used_percent?: unknown;
  reset_at?: unknown;
  limit_window_seconds?: unknown;
};

type QuotaPayload = {
  plan_type?: unknown;
  rate_limit?: {
    allowed?: unknown;
    primary_window?: QuotaWindowInput;
    secondary_window?: QuotaWindowInput;
  };
  code_review_rate_limit?: { primary_window?: QuotaWindowInput };
};

let quotaFetchOverride: typeof fetch | undefined;

/** Test seam: inject a fake fetch while keeping production code unchanged. */
export async function withCodexQuotaFetch<T>(
  fetchImpl: typeof fetch,
  run: () => Promise<T>,
): Promise<T> {
  const previous = quotaFetchOverride;
  quotaFetchOverride = fetchImpl;
  try {
    return await run();
  } finally {
    quotaFetchOverride = previous;
  }
}

export type CodexQuotaFetchResult =
  | {
      status: "ok";
      windows: OAuthQuotaWindow[];
      planType?: string;
      limitReached?: boolean;
    }
  | { status: "error"; errorCode: string; reason?: string };

export type CodexQuotaFetchOptions = {
  fetch?: typeof fetch;
  timeoutMs?: number;
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function windowFrom(
  id: OAuthQuotaWindow["id"],
  input: QuotaWindowInput | undefined,
): OAuthQuotaWindow | undefined {
  const used = finiteNumber(input?.used_percent);
  if (used === undefined) return undefined;
  const usedPercent = Math.max(0, Math.min(100, used));
  return {
    id,
    usedPercent,
    remainingPercent: Math.round((100 - usedPercent) * 10) / 10,
    ...(finiteNumber(input?.reset_at) !== undefined
      ? { resetAt: finiteNumber(input?.reset_at) }
      : {}),
    ...(finiteNumber(input?.limit_window_seconds) !== undefined
      ? { limitWindowSeconds: finiteNumber(input?.limit_window_seconds) }
      : {}),
  };
}

/** Parse a vendor response into the stable renderer contract. */
export function parseCodexQuota(payload: unknown): CodexQuotaFetchResult {
  if (!payload || typeof payload !== "object") {
    return { status: "error", errorCode: "PROVIDER_QUOTA_INVALID_RESPONSE" };
  }
  const quota = payload as QuotaPayload;
  const windows = [
    windowFrom("primary", quota.rate_limit?.primary_window),
    windowFrom("secondary", quota.rate_limit?.secondary_window),
    windowFrom("code_review", quota.code_review_rate_limit?.primary_window),
  ].filter((window): window is OAuthQuotaWindow => window !== undefined);
  if (windows.length === 0) {
    return { status: "error", errorCode: "PROVIDER_QUOTA_INVALID_RESPONSE" };
  }
  return {
    status: "ok",
    windows,
    ...(typeof quota.plan_type === "string" ? { planType: quota.plan_type } : {}),
    ...(typeof quota.rate_limit?.allowed === "boolean"
      ? { limitReached: !quota.rate_limit.allowed }
      : {}),
  };
}

function statusErrorCode(status: number): string {
  if (status === 401 || status === 403) return "PROVIDER_UNAUTHORIZED";
  if (status === 429) return "PROVIDER_RATE_LIMITED";
  return "PROVIDER_QUOTA_FETCH_FAILED";
}

/**
 * Fetch one quota snapshot. The caller supplies auth headers built from a
 * freshly resolved OAuth token; this function never logs or returns them.
 */
export async function fetchCodexQuota(
  headers: Record<string, string>,
  options: CodexQuotaFetchOptions = {},
): Promise<CodexQuotaFetchResult> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? 8_000,
  );
  try {
    const doFetch = options.fetch ?? quotaFetchOverride ?? fetch;
    const response = await doFetch(CODEX_USAGE_URL, {
      headers,
      signal: controller.signal,
    });
    if (!response.ok) {
      return { status: "error", errorCode: statusErrorCode(response.status) };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { status: "error", errorCode: "PROVIDER_QUOTA_INVALID_RESPONSE" };
    }
    return parseCodexQuota(payload);
  } catch (error) {
    const aborted = controller.signal.aborted;
    const detail = error instanceof Error ? error.message : String(error);
    return {
      status: "error",
      errorCode: aborted ? "TIMEOUT" : "PROVIDER_QUOTA_FETCH_FAILED",
      reason: aborted ? "quota request timed out" : detail,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/** Build only the headers the quota endpoint needs. */
export function codexQuotaHeaders(auth: {
  apiKey?: string;
  headers?: Record<string, unknown>;
}): Record<string, string> | null {
  const raw = auth.headers ?? {};
  const bearer = (() => {
    const fromHeader = Object.entries(raw).find(
      ([key]) => key.toLowerCase() === "authorization",
    )?.[1];
    const value = typeof fromHeader === "string" ? fromHeader : auth.apiKey;
    const match = value?.trim().match(/^Bearer\s+(.+)$/i);
    return (match?.[1] ?? value)?.trim() || null;
  })();
  if (!bearer) return null;
  const accountEntry = Object.entries(raw).find(
    ([key]) => key.toLowerCase() === "chatgpt-account-id",
  );
  const accountId =
    typeof accountEntry?.[1] === "string" ? accountEntry[1].trim() : "";
  if (!accountId) return null;
  return {
    Authorization: `Bearer ${bearer}`,
    "ChatGPT-Account-Id": accountId,
    Accept: "application/json",
  };
}
