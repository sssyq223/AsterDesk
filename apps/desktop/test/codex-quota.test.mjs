import assert from "node:assert/strict";
import test from "node:test";
import {
  CODEX_USAGE_URL,
  codexQuotaHeaders,
  fetchCodexQuota,
  parseCodexQuota,
} from "../electron/main/codex-quota.ts";
const quotaPayload = {
  plan_type: "plus",
  rate_limit: {
    allowed: true,
    primary_window: {
      used_percent: 56,
      reset_at: 1797681036,
      limit_window_seconds: 18000,
    },
    secondary_window: {
      used_percent: 78,
      reset_at: 1798163594,
      limit_window_seconds: 604800,
    },
  },
  code_review_rate_limit: {
    primary_window: { used_percent: 12, reset_at: 1797681036 },
  },
};
function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}
test("parses the ChatGPT usage payload into remaining percentages", () => {
  const result = parseCodexQuota(quotaPayload);
  assert.equal(result.status, "ok");
  assert.equal(result.planType, "plus");
  assert.equal(result.limitReached, false);
  assert.deepEqual(
    result.windows.map((window) => [
      window.id,
      window.remainingPercent,
      window.resetAt,
      window.limitWindowSeconds,
    ]),
    [
      ["primary", 44, 1797681036, 18000],
      ["secondary", 22, 1798163594, 604800],
      ["code_review", 88, 1797681036, undefined],
    ],
  );
});
test("rejects a payload without usable windows instead of inventing a balance", () => {
  assert.deepEqual(parseCodexQuota({ plan_type: "plus" }), {
    status: "error",
    errorCode: "PROVIDER_QUOTA_INVALID_RESPONSE",
  });
});
test("maps HTTP failures to stable error codes without returning response bodies", async () => {
  const secret = "secret-response-body";
  for (const [status, expected] of [
    [401, "PROVIDER_UNAUTHORIZED"],
    [403, "PROVIDER_UNAUTHORIZED"],
    [429, "PROVIDER_RATE_LIMITED"],
    [500, "PROVIDER_QUOTA_FETCH_FAILED"],
  ]) {
    const result = await fetchCodexQuota(
      { Authorization: "Bearer secret" },
      {
        fetch: async () => ({
          ok: false,
          status,
          json: async () => ({ message: secret }),
        }),
      },
    );
    assert.deepEqual(result, { status: "error", errorCode: expected });
    assert.ok(!JSON.stringify(result).includes(secret));
  }
});
test("builds only the vendor quota headers and refuses incomplete auth", () => {
  const headers = codexQuotaHeaders({
    apiKey: "Bearer access-token",
    headers: {
      Authorization: "Bearer access-token",
      "ChatGPT-Account-Id": "account-id",
      "X-Secret": "must-not-cross",
    },
  });
  assert.deepEqual(headers, {
    Authorization: "Bearer access-token",
    "ChatGPT-Account-Id": "account-id",
    Accept: "application/json",
  });
  assert.equal(codexQuotaHeaders({ apiKey: "Bearer access-token" }), null);
});
test("fetches the vendor-owned usage endpoint", async () => {
  const calls = [];
  const result = await fetchCodexQuota(
    { Authorization: "Bearer access-token", "ChatGPT-Account-Id": "account-id" },
    {
      fetch: async (url, init) => {
        calls.push({ url, init });
        return jsonResponse(200, quotaPayload);
      },
    },
  );
  assert.equal(result.status, "ok");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CODEX_USAGE_URL);
  const headers = calls[0].init.headers;
  assert.equal(headers.Authorization, "Bearer access-token");
  assert.equal(headers["ChatGPT-Account-Id"], "account-id");
});

test("reports the underlying fetch failure without returning secrets", async () => {
  const secret = "secret-network-detail";
  const result = await fetchCodexQuota(
    { Authorization: "Bearer secret" },
    {
      fetch: async () => {
        throw new Error(secret);
      },
    },
  );
  assert.equal(result.status, "error");
  assert.equal(result.errorCode, "PROVIDER_QUOTA_FETCH_FAILED");
  assert.match(result.reason ?? "", /secret-network-detail/);
  assert.ok(!result.reason?.includes("Bearer"));
});
