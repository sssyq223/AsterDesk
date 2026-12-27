import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { check } from "./check.js";
import { pack } from "./pack.js";
import { scaffold } from "./templates.js";

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-devkit-pack-"));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  while (created.length) {
    await rm(created.pop()!, { recursive: true, force: true });
  }
});

type ReadEntry = { name: string; method: number; data: Buffer };

/**
 * Sequential local-header reader matching host-core's `extract_zip_bytes`.
 * If this can read the package, so can the installer.
 */
function readZipLikeHostCore(bytes: Buffer): ReadEntry[] {
  expect(bytes.length).toBeGreaterThanOrEqual(22);
  const entries: ReadEntry[] = [];
  let offset = 0;
  while (offset + 30 <= bytes.length) {
    const sig = bytes.readUInt32LE(offset);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    expect(sig).toBe(0x04034b50);
    const method = bytes.readUInt16LE(offset + 8);
    const compSize = bytes.readUInt32LE(offset + 18);
    const nameLen = bytes.readUInt16LE(offset + 26);
    const extraLen = bytes.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const nameEnd = nameStart + nameLen;
    expect(nameEnd + extraLen + compSize).toBeLessThanOrEqual(bytes.length);
    const name = bytes.subarray(nameStart, nameEnd).toString("utf8");
    const dataStart = nameEnd + extraLen;
    const dataEnd = dataStart + compSize;
    entries.push({ name, method, data: bytes.subarray(dataStart, dataEnd) });
    offset = dataEnd;
  }
  return entries;
}

describe("pack", () => {
  it("writes a store-only piplug host-core can extract", async () => {
    const dir = join(await tempDir(), "packable");
    await scaffold({ dir, template: "full-demo" });

    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const id = "Acme-Labs_1.Notes_v2";
    await writeFile(manifestPath, JSON.stringify({ ...manifest, id }));

    const result = await pack(dir);
    expect(result.check.manifest?.id).toBe(id);
    expect(result.fileName).toBe(`${id}-0.1.0.piplug`);
    expect(result.packagePath).toBe(join(dir, "dist", result.fileName));

    const bytes = await readFile(result.packagePath);
    expect(bytes.length).toBe(result.byteLength);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(result.shasum);

    const entries = readZipLikeHostCore(bytes);
    // Every entry must be stored: `extract_zip_bytes` bails on method != 0.
    expect(entries.every((entry) => entry.method === 0)).toBe(true);
    expect(entries.map((entry) => entry.name).sort()).toEqual([
      "README.md",
      "main.js",
      "manifest.json",
      "renderer/index.html",
      "skills/packable.md",
    ]);
    expect(result.fileCount).toBe(entries.length);

    const manifestEntry = entries.find((entry) => entry.name === "manifest.json")!;
    expect(JSON.parse(manifestEntry.data.toString("utf8")).id).toBe(id);
    const onDisk = await readFile(join(dir, "renderer/index.html"));
    const packed = entries.find((entry) => entry.name === "renderer/index.html")!;
    expect(packed.data.equals(onDisk)).toBe(true);
  });

  it("uses forward slashes so nested paths extract on every platform", async () => {
    const dir = join(await tempDir(), "nested");
    await scaffold({ dir, template: "panel-basic" });
    const bytes = await readFile((await pack(dir)).packagePath);
    const names = readZipLikeHostCore(bytes).map((entry) => entry.name);
    expect(names).toContain("renderer/index.html");
    expect(names.some((name) => name.includes("\\"))).toBe(false);
  });

  it("excludes node_modules and its own dist output", async () => {
    const dir = join(await tempDir(), "excluded");
    await scaffold({ dir, template: "panel-basic" });
    await mkdir(join(dir, "node_modules/dep"), { recursive: true });
    await writeFile(join(dir, "node_modules/dep/index.js"), "noop", "utf8");

    await pack(dir);
    // Second pack must not swallow the first package.
    const bytes = await readFile((await pack(dir)).packagePath);
    const names = readZipLikeHostCore(bytes).map((entry) => entry.name);
    expect(names.some((name) => name.startsWith("node_modules/"))).toBe(false);
    expect(names.some((name) => name.startsWith("dist/"))).toBe(false);
  });

  it("honours an explicit output directory", async () => {
    const dir = join(await tempDir(), "outdir");
    await scaffold({ dir, template: "panel-basic" });
    const out = join(await tempDir(), "artifacts");
    const result = await pack(dir, { outDir: out });
    expect(result.packagePath).toBe(join(out, "local.outdir-0.1.0.piplug"));
    await expect(readFile(result.packagePath)).resolves.toBeInstanceOf(Buffer);
  });

  it("rejects a reserved manifest id before writing a package", async () => {
    const dir = join(await tempDir(), "reserved-id");
    await scaffold({ dir, template: "panel-basic" });
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    await writeFile(manifestPath, JSON.stringify({ ...manifest, id: "lpt1.notes" }));
    await expect(pack(dir)).rejects.toThrow(/plugin check failed: manifest\.id/);
  });

  it("refuses to package a plugin that fails check", async () => {
    const dir = join(await tempDir(), "broken");
    await scaffold({ dir, template: "panel-basic" });
    await rm(join(dir, "main.js"));
    await expect(pack(dir)).rejects.toThrow(/plugin check failed[\s\S]*main/);
  });

  it("surfaces check warnings alongside a successful pack", async () => {
    const dir = join(await tempDir(), "warned");
    await scaffold({ dir, template: "full-demo" });
    const result = await pack(dir);
    expect(result.check.ok).toBe(true);
    expect(result.check.warnings.map((w) => w.code)).toContain("permission.high-risk");
  });

  it("leaves credential files out of the package and lists them", async () => {
    const dir = join(await tempDir(), "secrets");
    await scaffold({ dir, template: "panel-basic" });
    await writeFile(join(dir, ".env"), "TOKEN=secret", "utf8");
    await writeFile(join(dir, ".env.local"), "TOKEN=secret", "utf8");
    await writeFile(join(dir, "server.key"), "-----BEGIN-----", "utf8");
    await mkdir(join(dir, "certs"), { recursive: true });
    await writeFile(join(dir, "certs/client.pem"), "-----BEGIN-----", "utf8");
    await writeFile(join(dir, ".npmrc"), "//registry/:_authToken=abc", "utf8");

    const result = await pack(dir);
    expect(result.skipped.sort()).toEqual([
      ".env",
      ".env.local",
      ".npmrc",
      "certs/client.pem",
      "server.key",
    ]);
    expect(result.check.warnings.map((w) => w.code)).toContain("package.secret-skipped");
    const names = readZipLikeHostCore(await readFile(result.packagePath)).map((e) => e.name);
    expect(names).not.toContain(".env");
    expect(names).not.toContain("certs/client.pem");
    expect(names).toContain("manifest.json");
  });

  it("orders entries by code unit so the sha256 does not depend on ICU", async () => {
    const dir = join(await tempDir(), "ordered");
    await scaffold({ dir, template: "panel-basic" });
    await writeFile(join(dir, "Zeta.txt"), "z", "utf8");
    await writeFile(join(dir, "alpha.txt"), "a", "utf8");
    await writeFile(join(dir, "_under.txt"), "u", "utf8");
    const names = readZipLikeHostCore(await readFile((await pack(dir)).packagePath)).map(
      (e) => e.name,
    );
    const top = names.filter((name) => !name.includes("/"));
    expect(top).toEqual([...top].sort());
    expect(top.indexOf("Zeta.txt")).toBeLessThan(top.indexOf("_under.txt"));
    expect(top.indexOf("_under.txt")).toBeLessThan(top.indexOf("alpha.txt"));
  });

  it("refuses an id that cannot name a package", async () => {
    const dir = join(await tempDir(), "badid");
    await scaffold({ dir, template: "panel-basic" });
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.id = "../Escape";
    await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
    await expect(pack(dir)).rejects.toThrow(/manifest\.id|plugin id/);
  });
});

describe("Session Expert packages", () => {
  async function fixture() {
    const dir = await tempDir();
    const expert = {
      id: "review", label: "Review", avatar: "./icon.svg", latest: "v2",
      versions: {
        v1: { entry: "./v1.js", promptFile: "prompt.md", skills: ["skill.md"] },
        v2: {
          subagents: { local: [{ name: "editor", description: "Edit", promptFile: "editor.md" }] },
          privateMcpServers: [
            { id: "local", transport: "stdio", command: "./server.js" },
            { id: "bare", transport: "stdio", command: "node" },
            { id: "remote", transport: "http", url: "https://api.example.test/mcp" },
          ],
        },
      },
    };
    const manifest = {
      schemaVersion: 1, id: "acme.review", name: "Review", version: "1.0.0", main: "main.js",
      permissions: ["agent.expert", "net.anyHost"], contributes: { experts: [expert] },
    };
    const save = () => writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
    const files = ["main.js", "v1.js", "prompt.md", "editor.md", "skill.md", "server.js"];
    await Promise.all(files.map(file => writeFile(join(dir, file), "content")));
    await writeFile(join(dir, "icon.svg"), "<svg/>");
    await save();
    return { dir, manifest, expert, save, files };
  }

  it("checks grants and ships resources from all versions without running their entries", async () => {
    const { dir, manifest, save, files } = await fixture();
    await writeFile(join(dir, "prompt.md"), Buffer.alloc(256 * 1024, 65));
    const result = await pack(dir);
    const entries = readZipLikeHostCore(await readFile(result.packagePath));
    expect(entries.map(e => e.name)).toEqual(expect.arrayContaining([...files, "icon.svg"]));
    expect(result.check.warnings).toContainEqual({
      code: "permission.high-risk", message: expect.stringMatching(/agent.expert.*net.anyHost/),
    });
    manifest.permissions.pop();
    await save();
    await expect(pack(dir)).rejects.toThrow(/net.domains/);
  });

  it("rejects missing or excluded files even when an excluded file exists on disk", async () => {
    const { dir, expert, save } = await fixture();
    await mkdir(join(dir, "dist"));
    await writeFile(join(dir, "dist", "excluded.js"), "content");
    expert.versions.v1.entry = "./dist/excluded.js";
    await save();
    for (const path of ["icon.svg", "prompt.md", "editor.md", "skill.md", "server.js"]) {
      await rm(join(dir, path));
    }
    const errors = (await check(dir)).errors;
    expect(errors.filter(e => e.code === "expert.resource-missing")).toHaveLength(6);
    await expect(pack(dir)).rejects.toThrow(/v1.entry.*excluded.js/);
  });

  it("limits text and avatar bytes and rejects invalid UTF-8 and active or mislabeled images", async () => {
    const { dir, expert, save } = await fixture();
    for (const file of ["icon.svg", "prompt.md", "editor.md", "skill.md"]) {
      await writeFile(join(dir, file), Buffer.alloc(256 * 1024 + 1));
    }
    expect((await check(dir)).errors.filter(e => e.code === "expert.resource-size")).toHaveLength(4);
    for (const file of ["prompt.md", "editor.md", "skill.md"]) {
      await writeFile(join(dir, file), Buffer.from([0xff]));
    }
    await writeFile(join(dir, "icon.svg"), '<svg><image href="https://example.test"/></svg>');
    expect((await check(dir)).errors.filter(e => e.code === "expert.resource-invalid")).toHaveLength(4);
    expert.avatar = "icon.png";
    await writeFile(join(dir, "icon.png"), "not an image");
    await save();
    await expect(pack(dir)).rejects.toThrow(/image content/);
  });
});
