import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHostOperations } from "./racp-host-operations.js";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function projectHost(paths: readonly string[]) {
  const projects = paths.map((path, index) => ({ id: index + 1, path, name: `project-${index + 1}` }));
  return {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      if (method === "projects.list") {
        return { projects } as T;
      }
      if (method === "projects.create") {
        const project = { id: projects.length + 1, path: String(params.path), name: `project-${projects.length + 1}` };
        projects.push(project);
        return { project } as T;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
}

async function fixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), "pi-plugin-remote-")));
  temporary.push(home);
  const root = join(home, "repo");
  const data = join(home, "host-data");
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(data);
  await writeFile(join(root, "docs", "guide.md"), "remote guide\n");
  await writeFile(join(root, "other.txt"), "outside declared scope");
  await writeFile(join(root, ".env"), "private fixture");
  await writeFile(join(data, "tokens.json"), "private host fixture");
  const operations = createHostOperations({
    getHost: () => projectHost([]),
    runtime: { compact: async () => ({ accepted: true }), isBusy: () => false },
    browseRoot: home,
    dataDir: data,
  });
  expect(operations.workspacePluginFiles, "Host must offer a separate scoped plugin read service").toBeDefined();
  const read = (operation: "list" | "preview", ref = "", scope = ["**"], path = root) =>
    operations.workspacePluginFiles!.read({ path, ref, operation, scope });
  return { home, root, data, read };
}

it("lists nested remote directories and previews text with real metadata", { timeout: 60_000 }, async () => {
  const { root, read } = await fixture();
  const listed = await read("list", "docs");
  expect(listed).toMatchObject({ kind: "list", entries: [{ name: "guide.md", path: "docs/guide.md", isDirectory: false, size: 13 }] });
  const preview = await read("preview", "docs/guide.md");
  expect(preview).toMatchObject({ kind: "text", content: "remote guide\n", size: 13, mtimeMs: expect.any(Number) });
  expect((preview as { mtimeMs: number }).mtimeMs).toBeGreaterThan(0);
  expect(await read("list")).not.toHaveProperty("entries.0.name", ".env");
  expect(JSON.stringify(await read("list"))).not.toContain('".env"');
  await writeFile(join(root, "image.png"), Buffer.from([137, 80, 78, 71]));
  expect(await read("preview", "image.png")).toMatchObject({ kind: "image", dataUrl: "data:image/png;base64,iVBORw==", size: 4 });
});

it("enforces scope on both the requested and canonical file", { timeout: 60_000 }, async () => {
  const { root, read } = await fixture();
  await mkdir(join(root, "other-dir"));
  await writeFile(join(root, "other-dir", "guide.md"), "outside declared scope");
  await symlink(join(root, "other-dir"), join(root, "docs", "alias"), process.platform === "win32" ? "junction" : "dir");
  expect(await read("list", "docs", ["docs/**"])).toMatchObject({ entries: [{ name: "alias", isDirectory: true }, { name: "guide.md" }] });
  expect(await read("list", "docs/alias", ["docs/**"])).toMatchObject({ entries: [] });
  await expect(read("preview", "docs/alias/guide.md", ["docs/**"])).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  await expect(read("preview", "other.txt", ["docs/**"])).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  expect(JSON.stringify(await read("list", "docs", []))).not.toContain("guide.md");
});

it("caps a remote directory listing at the plugin SDK limit", { timeout: 60_000 }, async () => {
  const { root, read } = await fixture();
  await Promise.all(Array.from({ length: 1005 }, (_, index) =>
    writeFile(join(root, `item-${String(index).padStart(4, "0")}.txt`), ""),
  ));
  const result = await read("list", "", ["**"]);
  expect(result).toMatchObject({ kind: "list" });
  if (result.kind !== "list") throw new Error("expected a directory listing");
  expect(result.entries).toHaveLength(1000);
});

it("refuses credentials, escaped links, protected Host data and browse-root escapes", { timeout: 60_000 }, async () => {
  const { home, root, data, read } = await fixture();
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(data, join(root, "host-link"), linkType);
  const outside = await realpath(await mkdtemp(join(tmpdir(), "pi-plugin-outside-")));
  temporary.push(outside);
  await writeFile(join(outside, "other.txt"), "outside");
  await symlink(outside, join(root, "escape"), linkType);
  for (const ref of [".env", "escape/other.txt", "host-link/tokens.json", "../host-data/tokens.json", "/etc/passwd", "C:\\secrets.txt", "docs/\u0000bad"]) {
    await expect(read("preview", ref)).rejects.toMatchObject({ code: expect.stringMatching(/FORBIDDEN|INVALID_ARGUMENT/) });
  }
  for (const path of [data, outside]) {
    await expect(read("list", "", ["**"], path)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  }
  expect(JSON.stringify(await read("list"))).not.toMatch(/"escape"|host-link/);
  expect(home).not.toBe(outside);
});

it("allows an explicitly registered workspace root outside the browse root", { timeout: 60_000 }, async () => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-plugin-registered-")));
  temporary.push(scratch);
  const browseRoot = join(scratch, "home");
  const root = join(scratch, "workspace", "repo");
  const unregistered = join(scratch, "workspace", "other");
  await mkdir(browseRoot);
  await mkdir(root, { recursive: true });
  await mkdir(unregistered);
  await writeFile(join(root, "README.md"), "registered workspace\n");
  const host = projectHost([]);
  const operations = createHostOperations({
    getHost: () => host,
    runtime: { compact: async () => ({ accepted: true }), isBusy: () => false },
    browseRoot,
    dataDir: join(scratch, "host-data"),
  });
  const read = (path: string) => operations.workspacePluginFiles!.read({
    path,
    ref: "",
    operation: "list",
    scope: ["**"],
  });

  await expect(read(root)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  await operations.projects.register(root);
  expect(await read(root)).toMatchObject({
    kind: "list",
    entries: [{ name: "README.md", path: "README.md", isDirectory: false }],
  });
  await expect(read(unregistered)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
});

it("returns explicit oversized/binary results and missing-file errors", { timeout: 60_000 }, async () => {
  const { root, read } = await fixture();
  await writeFile(join(root, "large.txt"), "x".repeat(512 * 1024 + 1));
  await writeFile(join(root, "binary.dat"), Buffer.from([1, 0, 2]));
  expect(await read("preview", "large.txt")).toMatchObject({ kind: "tooLarge", size: 512 * 1024 + 1 });
  expect(await read("preview", "binary.dat")).toMatchObject({ kind: "binary", size: 3 });
  await expect(read("preview", "missing.txt")).rejects.toMatchObject({ code: "REMOTE_PATH_NOT_FOUND" });
  await expect(read("preview", "docs")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
});

it("refuses credential directories used as the workspace root, including aliases", { timeout: 60_000 }, async () => {
  const { home, read } = await fixture();
  const credentials = join(home, ".aws");
  const alias = join(home, "credential-alias");
  await mkdir(credentials);
  await writeFile(join(credentials, "credentials"), "private fixture");
  await symlink(credentials, alias, process.platform === "win32" ? "junction" : "dir");
  for (const path of [credentials, alias]) {
    await expect(read("list", "", ["**"], path)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(read("preview", "credentials", ["**"], path)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  }
});

it("enforces requested scopes and protects credentials and custom profile data without links", { timeout: 60_000 }, async () => {
  const { home, root, data, read } = await fixture();
  await expect(read("preview", "other.txt", ["docs/**"])).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  expect(await read("list", "docs", [])).toMatchObject({ entries: [] });
  for (const name of [".env", ".env.production", "id_rsa"]) {
    await writeFile(join(root, name), "sensitive fixture");
    await expect(read("preview", name)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    expect(JSON.stringify(await read("list"))).not.toContain(`"${name}"`);
  }
  await expect(read("list", "", ["**"], data)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  await expect(read("preview", "host-data/tokens.json", ["**"], home)).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  expect(JSON.stringify(await read("list", "", ["**"], home))).not.toContain('"host-data"');
});

it("rejects file symlink aliases to credentials, escaped files and out-of-scope files when supported", { timeout: 60_000 }, async (context) => {
  const { root, read } = await fixture();
  try {
    await symlink(join(root, ".env"), join(root, "docs", "credential.txt"), "file");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      context.skip("Windows file symlink creation is unavailable; directory junction containment and non-link security tests still run");
      return;
    }
    throw error;
  }
  const outside = await realpath(await mkdtemp(join(tmpdir(), "pi-plugin-file-outside-")));
  temporary.push(outside);
  await writeFile(join(outside, "other.txt"), "outside");
  await symlink(join(outside, "other.txt"), join(root, "escape.txt"), "file");
  await symlink(join(root, "other.txt"), join(root, "docs", "alias.txt"), "file");
  for (const ref of ["docs/credential.txt", "escape.txt", "docs/alias.txt"]) {
    await expect(read("preview", ref, ["docs/**"])).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  }
  expect(JSON.stringify(await read("list", "docs", ["docs/**"]))).not.toMatch(/credential.txt|alias.txt/);
  expect(JSON.stringify(await read("list"))).not.toContain("escape.txt");
});