import { describe, expect, it } from "vitest";
import { isLoopbackHost, resolveMcpRefs, validateMcpServer } from "./mcp-config.js";

function error(raw: unknown): string {
  const result = validateMcpServer(raw);
  if (result.ok) throw new Error("expected the server entry to be rejected");
  return result.error;
}

describe("validateMcpServer (stdio)", () => {
  it("accepts a bare command with args and env", () => {
    const result = validateMcpServer({
      id: "files",
      transport: "stdio",
      command: "mcp-files",
      args: ["--root", "."],
      env: { TOKEN: { setting: "token" }, MODE: "read" },
    });
    expect(result.ok).toBe(true);
  });

  it("accepts a plugin-relative command", () => {
    expect(validateMcpServer({ id: "a", transport: "stdio", command: "bin/server.js" }).ok).toBe(
      true,
    );
  });

  it("rejects absolute paths and parent traversal", () => {
    expect(error({ id: "a", transport: "stdio", command: "/usr/bin/x" })).toMatch(/absolute/);
    expect(error({ id: "a", transport: "stdio", command: "C:\\x.exe" })).toMatch(/absolute/);
    expect(error({ id: "a", transport: "stdio", command: "../x" })).toMatch(/\.\./);
  });

  it("rejects shell-shaped commands", () => {
    expect(error({ id: "a", transport: "stdio", command: "x && y" })).toMatch(/executable name/);
  });

  it("rejects http-only fields", () => {
    expect(
      error({ id: "a", transport: "stdio", command: "x", url: "https://example.com" }),
    ).toMatch(/must not set url/);
  });

  it("rejects bad env keys and reference shapes", () => {
    expect(error({ id: "a", transport: "stdio", command: "x", env: { "BAD-KEY": "1" } })).toMatch(
      /not allowed/,
    );
    expect(error({ id: "a", transport: "stdio", command: "x", env: { A: { setting: "" } } })).toMatch(
      /must be a string/,
    );
  });
});

describe("validateMcpServer (http)", () => {
  it("accepts https endpoints with header references", () => {
    const result = validateMcpServer({
      id: "remote",
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: { setting: "apiKey" } },
    });
    expect(result.ok).toBe(true);
  });

  it("allows plain http endpoints, including LAN servers", () => {
    expect(validateMcpServer({ id: "a", transport: "http", url: "http://127.0.0.1:3000" }).ok).toBe(
      true,
    );
    expect(validateMcpServer({ id: "a", transport: "http", url: "http://192.168.1.20:8080/mcp" }).ok).toBe(
      true,
    );
    expect(validateMcpServer({ id: "a", transport: "http", url: "http://example.com" }).ok).toBe(
      true,
    );
  });

  it("rejects unsupported protocols, bad urls and stdio-only fields", () => {
    expect(error({ id: "a", transport: "http", url: "file:///etc/passwd" })).toMatch(
      /http or https/,
    );
    expect(error({ id: "a", transport: "http", url: "not a url" })).toMatch(/valid absolute url/);
    expect(error({ id: "a", transport: "http", url: "https://x", command: "y" })).toMatch(
      /must not set command/,
    );
  });
});

describe("validateMcpServer (shape)", () => {
  it("rejects bad ids and transports", () => {
    expect(error({ id: "9bad", transport: "stdio", command: "x" })).toMatch(/id must match/);
    expect(error({ id: "a", transport: "ws" })).toMatch(/transport must be/);
    expect(error(null)).toMatch(/must be an object/);
  });
});

describe("isLoopbackHost", () => {
  it("recognises loopback forms", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.9.9.9")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });
});

describe("resolveMcpRefs", () => {
  it("resolves literals and settings references", () => {
    expect(resolveMcpRefs({ A: "1", B: { setting: "b" } }, { b: 42 })).toEqual({
      ok: true,
      values: { A: "1", B: "42" },
    });
  });

  it("fails when a referenced setting is missing or not scalar", () => {
    const missing = resolveMcpRefs({ A: { setting: "a" } }, {});
    expect(missing).toEqual({ ok: false, error: 'setting "a" is not configured' });
    const object = resolveMcpRefs({ A: { setting: "a" } }, { a: { nested: true } });
    expect(object.ok).toBe(false);
  });

  it("returns an empty map for no declarations", () => {
    expect(resolveMcpRefs(undefined, {})).toEqual({ ok: true, values: {} });
  });
});

describe("MCP config hardening", () => {
  const stdio = { id: "safe", transport: "stdio", command: "server" };
  const http = { id: "safe", transport: "http", url: "https://example.com/mcp" };
  const prototypeKeys = [...Object.getOwnPropertyNames(Object.prototype), "prototype"];
  const protectedEnvKeys = [
    "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
    "NODE_OPTIONS", "BASH_ENV", "ENV", "PYTHONSTARTUP", "PATH", "PATHEXT",
    "COMSPEC", "SYSTEMROOT", "PI_PLUGIN_ID",
  ];
  // Simulate untyped manifest/runtime input without weakening the public SDK types.
  const resolveUnknown = resolveMcpRefs as (
    record: unknown, settings: unknown, mode?: "env" | "headers",
  ) => ReturnType<typeof resolveMcpRefs>;

  it.each(protectedEnvKeys)("rejects protected env override %s in any casing", (name) => {
    for (const key of [name, name.toLowerCase(), name[0] + name.slice(1).toLowerCase()]) {
      const env = { [key]: "private-value" };
      expect(validateMcpServer({ ...stdio, env }).ok, key).toBe(false);
      expect(resolveMcpRefs(env, {}, "env").ok, key).toBe(false);
      expect(resolveMcpRefs(env, {}).ok, key).toBe(true);
      expect(resolveMcpRefs(env, {}, "headers").ok, key).toBe(!key.includes("_"));
    }
  });

  it.each(prototypeKeys)("rejects special/prototype key %s case-insensitively", (name) => {
    for (const key of [name, name.toUpperCase()]) {
      const record = { [key]: "private-value" };
      expect(validateMcpServer({ ...stdio, env: record }).ok, key).toBe(false);
      expect(validateMcpServer({ ...http, headers: record }).ok, key).toBe(false);
      for (const mode of [undefined, "env", "headers"] as const) {
        expect(resolveMcpRefs(record, {}, mode).ok, key).toBe(false);
        expect(resolveMcpRefs({ TOKEN: { setting: key } }, { [key]: "private-value" }, mode).ok, key).toBe(false);
      }
    }
  });

  it("rejects malformed reference records and values without throwing or echoing secrets", () => {
    const inheritedRef = Object.create({ setting: "private-value" }) as object;
    const arrayRef = Object.assign([], { setting: "private-value" });
    const malformedValues: unknown[] = [
      null, undefined, 7, true, Symbol("private-value"), () => "private-value", [],
      {}, { setting: "" }, { setting: null }, { setting: 4 },
      { setting: "private-value\0" }, { setting: { toString: () => "private-value" } },
      inheritedRef, arrayRef,
    ];
    for (const value of malformedValues) {
      expect(validateMcpServer({ ...stdio, env: { TOKEN: value } }).ok).toBe(false);
      expect(validateMcpServer({ ...http, headers: { Authorization: value } }).ok).toBe(false);
      const result = resolveUnknown({ TOKEN: value }, {});
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-value");
    }
    for (const record of [null, [], "private-value", 1, false, Symbol("private-value"), () => {}]) {
      expect(validateMcpServer({ ...stdio, env: record }).ok).toBe(false);
      const result = resolveUnknown(record, {});
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-value");
    }
  });

  it("reads only own settings and accepts null-prototype maps", () => {
    const inherited = Object.create({ token: "private-value" }) as Record<string, unknown>;
    expect(resolveMcpRefs({ TOKEN: { setting: "token" } }, inherited).ok).toBe(false);
    const settings = Object.assign(Object.create(null) as Record<string, unknown>, { token: "own-value" });
    expect(resolveMcpRefs({ TOKEN: { setting: "token" } }, settings, "env")).toEqual({
      ok: true, values: { TOKEN: "own-value" },
    });
    for (const value of [null, undefined, [], "private-value", 42]) {
      expect(resolveUnknown({ TOKEN: { setting: "token" } }, value).ok).toBe(false);
    }
  });

  it.each([undefined, "env", "headers"] as const)("rejects NUL literals and resolved values in mode %s", (mode) => {
    const literal = { TOKEN: "private-value\0" };
    expect(validateMcpServer({ ...stdio, env: literal }).ok).toBe(false);
    expect(validateMcpServer({ ...http, headers: literal }).ok).toBe(false);
    for (const result of [
      resolveMcpRefs(literal, {}, mode),
      resolveMcpRefs({ TOKEN: { setting: "token" } }, { token: "private-value\0" }, mode),
      resolveMcpRefs({ ["TOKEN\0"]: "private-value" }, {}, mode),
    ]) {
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-value");
    }
  });

  it.each(["\r", "\n", "\r\n"])("rejects header breaks %j, including settings", (control) => {
    const token = "private-value" + control + "Injected: value";
    expect(validateMcpServer({ ...http, headers: { Authorization: token } }).ok).toBe(false);
    for (const result of [
      resolveMcpRefs({ Authorization: token }, {}, "headers"),
      resolveMcpRefs({ Authorization: { setting: "token" } }, { token }, "headers"),
    ]) {
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-value");
    }
    expect(resolveMcpRefs({ TOKEN: token }, {}, "env").ok).toBe(true);
    expect(resolveMcpRefs({ TOKEN: token }, {}).ok).toBe(true);
  });

  it("enforces mode-specific key patterns without narrowing legacy valid keys", () => {
    expect(resolveMcpRefs({ "X-Token": "ok" }, {}).ok).toBe(true);
    expect(resolveMcpRefs({ "X-Token": "ok" }, {}, "headers").ok).toBe(true);
    expect(resolveMcpRefs({ "X-Token": "ok" }, {}, "env").ok).toBe(false);
    expect(resolveMcpRefs({ BAD_HEADER: "ok" }, {}, "headers").ok).toBe(false);
  });

  it("preserves valid scalar settings through validation and resolution", () => {
    const env = {
      TOKEN: { setting: "token" }, ZERO: { setting: "zero" },
      NEGATIVE: { setting: "negative" }, ENABLED: { setting: "enabled" },
      DISABLED: { setting: "disabled" }, MODE: "read",
    };
    expect(validateMcpServer({ ...stdio, env }).ok).toBe(true);
    const settings = { token: "secret-value", zero: 0, negative: -1.5, enabled: true, disabled: false };
    const expected = { ok: true, values: { TOKEN: "secret-value", ZERO: "0", NEGATIVE: "-1.5", ENABLED: "true", DISABLED: "false", MODE: "read" } };
    expect(resolveMcpRefs(env, settings)).toEqual(expected);
    expect(resolveMcpRefs(env, settings, "env")).toEqual(expected);
    expect(resolveMcpRefs(env, settings, "headers")).toEqual(expected);
  });

  it("rejects non-scalars and non-finite numbers without coercion or secret leakage", () => {
    for (const token of [
      () => "private-value", Symbol("private-value"), NaN, Infinity, -Infinity,
      1n, { toString: () => { throw new Error("private-value"); } }, ["private-value"],
      null, undefined, "",
    ]) {
      const result = resolveMcpRefs({ TOKEN: { setting: "token" } }, { token });
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("private-value");
    }
  });

  it.each(["\0", "\r", "\n"])("rejects command and argument control character %j", (control) => {
    expect(error({ ...stdio, command: "bin/private-value" + control })).not.toContain("private-value");
    expect(error({ ...stdio, args: ["private-value" + control] })).not.toContain("private-value");
  });

  it.each([
    "https://user:private-value@example.com/mcp", "https://@example.com/mcp",
    "https:user:private-value@example.com/mcp", "https:/user:private-value@example.com/mcp",
    "https:\\user:private-value@example.com/mcp", "https:\\\\user:private-value@example.com/mcp",
    "https://example.com/private-value\0",
  ])("rejects unsafe URL credentials or NUL without echoing the URL", (url) => {
    expect(error({ ...http, url })).not.toContain("private-value");
  });

  it("allows @ outside the URL authority and undefined records in each mode", () => {
    expect(validateMcpServer({ ...http, url: "https://example.com/path@name?mail=a@b" }).ok).toBe(true);
    for (const mode of [undefined, "env", "headers"] as const) {
      expect(resolveMcpRefs(undefined, {}, mode)).toEqual({ ok: true, values: {} });
    }
  });
});
