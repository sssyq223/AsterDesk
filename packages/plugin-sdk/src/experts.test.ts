import { describe, expect, it } from "vitest";
import * as sdk from "./index.js";
import type { PluginExpertContrib, PluginPermission } from "./index.js";

it("defines a session expert without wrapping or losing inferred tool names", () => {
  const expert = sdk.defineExpert({
    tools: { async inspect(_args, ctx) {
      const runtime: sdk.ExpertRuntimeContext = ctx;
      const state: sdk.ExpertSessionStateApi = runtime.state;
      const keys: string[] = await state.list();
      const saved: string | undefined = await state.readFile("review.txt");
      await state.writeFile("review.txt", saved ?? "");
      await state.deleteFile("review.txt");
      return { content: [{ type: "text", text: (await runtime.readWorkspaceFile?.("review.txt")) ?? keys.join(",") }] };
    } },
  });
  const tool: sdk.ExpertPrivateToolHandler = expert.tools.inspect;
  const module: sdk.ExpertModule = expert;
  expect(sdk.defineExpert(module)).toBe(expert);
  expect(tool).toBe(expert.tools.inspect);
});

const expert: PluginExpertContrib = {
  id: "review", label: "Review", latest: "2.0",
  versions: {
    "1.0": { prompt: "Review the request." },
    "2.0": {
      entry: "./review.mjs",
      baseModes: { allowed: ["agent", "ptc"], preferred: "agent" },
      privateTools: [{ name: "review", description: "Review the change" }],
      privateMcpServers: [{ id: "docs", transport: "stdio", command: "node" }],
      skills: ["skills/review.md"],
      subagents: { local: [{ name: "editor", description: "Check details", tools: ["review"] }] },
      roles: { main: { mcp: ["docs"] }, editor: { skills: ["skills/review.md"] } },
      checks: [{ id: "verify", appliesTo: ["delivery", "planDraft", "goalStage"] }],
    },
  },
};
const permissions: PluginPermission[] = ["agent.expert"];
const manifest = {
  schemaVersion: 1, id: "acme.review", name: "Review", version: "1.0.0", main: "main.js",
  permissions, contributes: { experts: [expert] },
};
const versionError = (old: unknown) => sdk.validateExpertContributions([
  { ...expert, versions: { ...expert.versions, "1.0": old } },
]);

describe("Session Expert declarations", () => {
  it("accepts coexisting versions and requires expert permission", () => {
    expect(sdk.validateManifest(manifest).manifest).toEqual(manifest);
    expect(sdk.validateManifest({ ...manifest, schemaVersion: 2 }).ok).toBe(false);
    expect(sdk.PLUGIN_PERMISSIONS).toEqual(expect.arrayContaining(["agent.expert", "net.anyHost"]));
    for (const denied of [undefined, [], ["agent.extension"], "agent.expert", ["agent.expert", 1]]) {
      expect(sdk.validateManifest({ ...manifest, permissions: denied }).error).toContain("agent.expert");
    }
    expect(sdk.validateManifest({ ...manifest, permissions: [], contributes: { experts: [] } }).ok).toBe(true);
  });

  it("rejects invalid, inherited or duplicate declarations", () => {
    for (const invalid of [
      { latest: { toString: 42 } },
      { latest: "constructor" }, { latest: "3.0" }, { id: "prototype" }, { versions: {} },
      { versions: { "2.0": {}, constructor: {} } }, { avatar: "remote.js" }, { description: 5 },
    ]) {
      expect(sdk.validateExpertContributions([{ ...expert, ...invalid }])).toBeDefined();
    }
    expect(sdk.validateContributions({ experts: [expert, expert] })).toContain("duplicate");
    expect(versionError({ roles: { editor: {} } })).toContain("unknown role");
    expect(versionError({ roles: { constructor: {} } })).toContain("invalid role");
    expect(versionError({ baseModes: { allowed: ["agent"], preferred: "ptc" } })).toContain("preferred");
    expect(versionError({ checks: [{ id: "x", appliesTo: ["unknown"] }] })).toContain("surface");
    expect(versionError({ privateTools: ["a-b", "a_b"].map(name => ({ name, description: "T" })) })).toContain("colliding");
    expect(versionError({ subagents: { local: [{ name: "main", description: "T" }] } })).toContain("reserved");
  });

  it("keeps named and inline grants within the declaring version", () => {
    for (const refs of [{ tools: ["review"] }, { mcp: ["docs"] }, { skills: ["skills/review.md"] }]) {
      expect(versionError({ roles: { main: refs } })).toContain("undeclared");
      const local = [{ name: "writer", description: "Write", ...refs }];
      expect(versionError({ subagents: { local } })).toContain("undeclared");
    }
  });

  it("checks every relative resource and rejects escaping or ambiguous file paths", () => {
    for (const path of ["../img.png", "dir\\..\\img.png", "C:\\img.png", "file:///img.png", "/img.png", "a\0.png", "dir/a:img.png"]) {
      expect(sdk.isValidExpertAvatarPath(path)).toBe(false);
      expect(versionError({ entry: path })).toContain("entry");
      expect(versionError({ promptFile: path })).toContain("promptFile");
      expect(versionError({ skills: [path] })).toContain("skills");
      const local = [{ name: "writer", description: "Write", promptFile: path }];
      expect(versionError({ subagents: { local } })).toContain("promptFile");
      expect(versionError({ privateMcpServers: [{ id: "x", transport: "stdio", command: path }] })).toContain("privateMcpServers");
    }
  });

  it("enforces per-plugin, per-expert and per-version caps", () => {
    expect(sdk.validateExpertContributions(Array(17).fill(expert))).toContain("16");
    const versions = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, {}]));
    expect(sdk.validateExpertContributions([{ ...expert, latest: "0", versions }])).toContain("16");
    expect(versionError({ privateTools: Array(33) })).toContain("32");
    expect(versionError({ privateMcpServers: Array(9) })).toContain("8");
    expect(versionError({ subagents: { local: Array(17) } })).toContain("16");
    expect(versionError({ checks: Array(17) })).toContain("16");
  });

  it("requires explicit HTTP host coverage even in non-latest versions", () => {
    const validate = (url: string, extra = {}) => {
      const old = { privateMcpServers: [{ id: "remote", transport: "http", url }] };
      const experts = [{ ...expert, versions: { ...expert.versions, "1.0": old } }];
      return sdk.validateManifest({ ...manifest, contributes: { experts }, ...extra });
    };
    const url = "https://api.example.test:9443/mcp";
    const grant = { permissions: [...permissions, "net.anyHost"] };
    expect(validate(url).error).toContain("net.domains");
    expect(validate(url, { net: { anyHost: true } }).error).toContain("net.anyHost");
    expect(validate("http://localhost/mcp").ok).toBe(false);
    expect(validate(url, { net: { domains: ["*.ample.test"] } }).ok).toBe(false);
    expect(validate(url, { net: { domains: ["*.EXAMPLE.test"] } }).ok).toBe(true);
    expect(validate(url, { net: { domains: ["api.example.test"] } }).ok).toBe(true);
    expect(validate(url, grant).ok).toBe(true);
    for (const invalid of ["https://@example.test", "http://name@example.test", "file:///demo"]) {
      expect(validate(invalid, grant).ok).toBe(false);
    }
    for (const host of ["metadata.google.internal", "169.254.169.254", "[::ffff:169.254.169.254]"]) {
      expect(validate("http://" + host, grant).error).toContain("metadata");
    }
    for (const value of [{ setting: "constructor" }, { setting: "x", other: true }, "a\r\nb"]) {
      const server = { id: "remote", transport: "http", url, headers: { X: value } };
      expect(versionError({ privateMcpServers: [server] })).toContain("setting reference");
    }
  });
});
