import { describe, expect, it } from "vitest";
import {
  isLocalNetDomain,
  isNetHostAllowed,
  isNetHostAllowedWithGrant,
  isNetSocketUrlAllowed,
  isNetSocketUrlAllowedWithGrant,
  isNetUrlAllowed,
  isNetUrlAllowedWithGrant,
  parseNetDomains,
  type PluginNetEgressGrant,
} from "./net-policy.js";

describe("parseNetDomains", () => {
  it("treats an absent list as no egress rather than an error", () => {
    expect(parseNetDomains(undefined)).toEqual({ ok: true, domains: [] });
    expect(parseNetDomains([])).toEqual({ ok: true, domains: [] });
  });

  it("normalizes case and drops duplicates", () => {
    expect(parseNetDomains(["API.GitHub.com", "api.github.com"])).toEqual({
      ok: true,
      domains: ["api.github.com"],
    });
  });

  it("accepts a subdomain wildcard", () => {
    expect(parseNetDomains(["*.example.com"]).domains).toEqual(["*.example.com"]);
  });

  it("rejects a bare wildcard so nobody declares their way to every host", () => {
    const result = parseNetDomains(["*"]);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/must not contain/);
  });

  it("rejects anything that is not a bare hostname", () => {
    for (const entry of [
      "https://api.github.com",
      "api.github.com/v3",
      "api.github.com:443",
      "api..github.com",
      "-github.com",
      "",
    ]) {
      expect(parseNetDomains([entry]).ok, entry).toBe(false);
    }
  });

  it("rejects non-array and non-string input", () => {
    expect(parseNetDomains("api.github.com").ok).toBe(false);
    expect(parseNetDomains([1]).ok).toBe(false);
  });
});

describe("isLocalNetDomain", () => {
  it("flags loopback, link-local, and cloud metadata hosts", () => {
    for (const entry of [
      "localhost",
      "*.localhost",
      "app.localhost",
      "127.0.0.1",
      "127.1.2.3",
      "0.0.0.0",
      "169.254.169.254",
      "169.254.0.7",
      "metadata.google.internal",
      "LOCALHOST.",
    ]) {
      expect(isLocalNetDomain(entry), entry).toBe(true);
    }
  });

  it("leaves public hosts alone", () => {
    for (const entry of [
      "api.github.com",
      "*.example.com",
      "10.0.0.1",
      "192.168.1.1",
      "localhost.example.com",
      "metadata.example.com",
    ]) {
      expect(isLocalNetDomain(entry), entry).toBe(false);
    }
  });
});

describe("isNetHostAllowed", () => {
  it("matches an exact host only", () => {
    expect(isNetHostAllowed("api.github.com", ["api.github.com"])).toBe(true);
    expect(isNetHostAllowed("evil.com", ["api.github.com"])).toBe(false);
  });

  it("matches the apex and its subdomains for a wildcard", () => {
    const domains = ["*.example.com"];
    expect(isNetHostAllowed("example.com", domains)).toBe(true);
    expect(isNetHostAllowed("a.b.example.com", domains)).toBe(true);
  });

  it("does not let a suffix collision through", () => {
    // The classic bug: endsWith("example.com") also matches notexample.com.
    expect(isNetHostAllowed("notexample.com", ["*.example.com"])).toBe(false);
    expect(isNetHostAllowed("example.com.evil.net", ["*.example.com"])).toBe(false);
  });

  it("allows nothing when the list is empty", () => {
    expect(isNetHostAllowed("api.github.com", [])).toBe(false);
  });
});

describe("isNetUrlAllowed", () => {
  it("allows an http(s) url whose host is declared", () => {
    expect(isNetUrlAllowed("https://api.github.com/user", ["api.github.com"])).toBe(true);
    expect(isNetUrlAllowed("http://api.github.com/user", ["api.github.com"])).toBe(true);
  });

  it("ignores userinfo and port when matching the host", () => {
    expect(isNetUrlAllowed("https://evil.com@api.github.com/", ["api.github.com"])).toBe(
      true,
    );
    expect(isNetUrlAllowed("https://api.github.com:8443/", ["api.github.com"])).toBe(true);
    // ...and the reverse must not sneak past: the real host is evil.com.
    expect(isNetUrlAllowed("https://api.github.com@evil.com/", ["api.github.com"])).toBe(
      false,
    );
  });

  it("refuses non-http schemes and unparseable input", () => {
    expect(isNetUrlAllowed("ws://api.github.com", ["api.github.com"])).toBe(false);
    expect(isNetUrlAllowed("file:///etc/passwd", ["api.github.com"])).toBe(false);
    expect(isNetUrlAllowed("not a url", ["api.github.com"])).toBe(false);
  });
});

const metadataHosts = [
  "169.254.169.254",
  "169.254.0.7",
  "metadata.google.internal",
  "METADATA.GOOGLE.INTERNAL.",
  "metadata",
  "instance-data",
  "100.100.100.200",
  "[fd00:ec2::254]",
  "[::ffff:169.254.169.254]",
  "[::169.254.169.254]",
  "[::ffff:100.100.100.200]",
];

describe("isNetHostAllowedWithGrant", () => {
  it("honors explicit any-host authority while normalizing allowlisted hosts", () => {
    expect(isNetHostAllowedWithGrant("outside.example", { domains: [], anyHost: true })).toBe(true);
    expect(isNetHostAllowedWithGrant(" API.GITHUB.COM. ", { domains: ["api.github.com"] })).toBe(true);
    expect(isNetHostAllowedWithGrant("outside.example", { domains: [] })).toBe(false);
    expect(isNetHostAllowedWithGrant("outside.example", { domains: [], anyHost: false })).toBe(false);
    expect(isNetHostAllowedWithGrant("  ", { domains: [], anyHost: true })).toBe(false);
  });

  it("blocks metadata even when explicitly allowlisted or granted any host", () => {
    for (const host of metadataHosts) {
      for (const anyHost of [false, true]) {
        const hostname = new URL(`http://${host}/`).hostname;
        expect(isNetHostAllowedWithGrant(hostname, { domains: [hostname], anyHost }), host).toBe(false);
      }
    }
  });
});

for (const { name, allows, protocols, rejectedProtocols } of [
  {
    name: "isNetUrlAllowedWithGrant",
    allows: isNetUrlAllowedWithGrant,
    protocols: ["http", "https"],
    rejectedProtocols: ["ws", "wss", "ftp", "file", "javascript", "data"],
  },
  {
    name: "isNetSocketUrlAllowedWithGrant",
    allows: isNetSocketUrlAllowedWithGrant,
    protocols: ["ws", "wss"],
    rejectedProtocols: ["http", "https", "ftp", "file", "javascript", "data"],
  },
]) {
  describe(name, () => {
    it("allows an outside host only with an effective any-host grant", () => {
      for (const protocol of protocols) {
        const url = `${protocol}://outside.example/path`;
        expect(allows(url, { domains: ["api.github.com"], anyHost: true })).toBe(true);
        expect(allows(url, { domains: [], anyHost: true })).toBe(true);
        expect(allows(url, { domains: ["api.github.com"], anyHost: false })).toBe(false);
        expect(allows(url, { domains: ["api.github.com"] })).toBe(false);
        expect(allows(url, { domains: [] })).toBe(false);
      }
    });

    it("preserves exact and wildcard allowlist matching without any-host authority", () => {
      for (const anyHost of [undefined, false]) {
        const grant: PluginNetEgressGrant = { domains: ["api.github.com", "*.example.com"], anyHost };
        for (const protocol of protocols) {
          for (const host of ["API.GITHUB.COM.", "example.com", "a.b.example.com"]) {
            expect(allows(`${protocol}://${host}:8443/path`, grant), host).toBe(true);
          }
          for (const host of ["notexample.com", "example.com.evil.net", "api.github.com@evil.com"]) {
            expect(allows(`${protocol}://${host}/`, grant), host).toBe(false);
          }
        }
      }
    });

    it("rejects malformed URLs and other protocols even with any-host authority", () => {
      const grant: PluginNetEgressGrant = { domains: ["api.github.com"], anyHost: true };
      for (const url of ["", "not a url", "/relative", "//api.github.com", `${protocols[0]}://`, `${protocols[0]}://[bad]/`]) {
        expect(allows(url, grant), url).toBe(false);
      }
      for (const protocol of rejectedProtocols) {
        const url = `${protocol}://api.github.com/path`;
        expect(allows(url, grant), url).toBe(false);
      }
    });

    it("always blocks metadata hosts, including URL-canonicalized mapped addresses", () => {
      for (const protocol of protocols) {
        for (const host of [...metadataHosts, "2852039166", "0xa9fea9fe"]) {
          const url = `${protocol}://${host}/latest/meta-data`;
          const domains = [new URL(url).hostname.toLowerCase().replace(/\.$/, "")];
          for (const anyHost of [undefined, false, true]) {
            expect(allows(url, { domains, anyHost }), url).toBe(false);
          }
        }
      }
    });

    it("retains explicit access to non-metadata local services", () => {
      for (const protocol of protocols) {
        for (const host of ["localhost", "127.0.0.1", "10.0.0.1", "[::1]"]) {
          const url = `${protocol}://${host}:8080/`;
          expect(allows(url, { domains: [host] }), url).toBe(true);
          expect(allows(url, { domains: [], anyHost: true }), url).toBe(true);
        }
      }
    });
  });
}

describe("legacy net policy compatibility", () => {
  it("keeps metadata allowlist decisions unchanged for existing callers", () => {
    const domains = ["169.254.169.254"];
    expect(isNetHostAllowed("169.254.169.254", domains)).toBe(true);
    expect(isNetUrlAllowed("http://169.254.169.254/", domains)).toBe(true);
    expect(isNetSocketUrlAllowed("ws://169.254.169.254/", domains)).toBe(true);
  });
});
