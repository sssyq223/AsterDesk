import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { check, HIGH_RISK_PERMISSIONS } from "./check.js";
import { scaffold } from "./templates.js";

const created: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-devkit-check-"));
  created.push(dir);
  return dir;
}

afterEach(async () => {
  while (created.length) {
    await rm(created.pop()!, { recursive: true, force: true });
  }
});

async function editManifest(
  dir: string,
  mutate: (manifest: Record<string, any>) => void,
): Promise<void> {
  const path = join(dir, "manifest.json");
  const manifest = JSON.parse(await readFile(path, "utf8"));
  mutate(manifest);
  await writeFile(path, JSON.stringify(manifest, null, 2), "utf8");
}

describe("check", () => {
  it("checks the session collaboration sidebar opt-in before packaging", async () => {
    const dir = join(await tempDir(), "sidebar");
    await scaffold({ dir, template: "skill-pack" });
    await editManifest(dir, (m) => { m.contributes.sessionCollaborationSidebar = true; });
    expect((await check(dir)).ok).toBe(true);
    await editManifest(dir, (m) => { m.contributes.sessionCollaborationSidebar = false; });
    expect((await check(dir)).errors).toContainEqual({
      code: "manifest.invalid",
      message: expect.stringContaining("sessionCollaborationSidebar"),
    });
  });

  it("checks panel launcher declarations before packaging", async () => {
    const dir = join(await tempDir(), "trigger");
    await scaffold({ dir, template: "panel-basic" });
    const trigger = { id: "km", pattern: "\\d+\\s*km", flags: "iu", title: "Kilometres" };
    await editManifest(dir, (m) => {
      m.contributes = { launcherTriggers: [trigger] };
    });
    const valid = await check(dir);
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.contributes?.launcherTriggers).toEqual([trigger]);

    await editManifest(dir, (m) => {
      m.contributes.launcherTriggers[0].pattern = "((a|aa))+";
    });
    expect((await check(dir)).errors).toContainEqual({
      code: "manifest.invalid",
      message: expect.stringContaining("launcherTriggers"),
    });
    await editManifest(dir, (m) => {
      m.contributes.launcherTriggers = [trigger];
      m.permissions = [];
    });
    expect((await check(dir)).errors).toContainEqual({
      code: "manifest.invalid",
      message: expect.stringContaining("ui.panel"),
    });
  });

  it("measures the package the way pack ships it: no dist/, no credential files", async () => {
    const dir = join(await tempDir(), "sized");
    await scaffold({ dir, template: "panel-basic" });
    const clean = await check(dir);
    expect(clean.ok).toBe(true);

    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist/old.piplug"), "x".repeat(4096), "utf8");
    await writeFile(join(dir, ".env"), "TOKEN=secret", "utf8");
    await writeFile(join(dir, "server.pem"), "-----BEGIN-----", "utf8");
    await writeFile(join(dir, ".npmrc"), "//registry/:_authToken=abc", "utf8");

    const result = await check(dir);
    expect(result.ok).toBe(true);
    expect(result.fileCount).toBe(clean.fileCount);
    expect(result.totalBytes).toBe(clean.totalBytes);
    const skipped = result.warnings.find((w) => w.code === "package.secret-skipped");
    expect(skipped?.message).toContain(".env");
    expect(skipped?.message).toContain("server.pem");
    expect(skipped?.message).toContain(".npmrc");
    expect(skipped?.message).not.toContain("dist/");
  });

  it("preserves a declared view scope and reports malformed scopes before packaging", async () => {
    const dir = join(await tempDir(), "scoped-view");
    await scaffold({ dir, template: "panel-basic" });
    await writeFile(join(dir, "view.html"), "<html></html>");
    const view = { id: "files", title: "Files", entry: "view.html", scope: "project" };
    await editManifest(dir, (m) => {
      m.permissions = [...(m.permissions ?? []), "ui.view"];
      m.contributes = { views: [view] };
    });
    const valid = await check(dir);
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.contributes?.views).toEqual([view]);

    await editManifest(dir, (m) => {
      m.contributes.views[0].scope = null;
    });
    const invalid = await check(dir);
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toContainEqual({
      code: "manifest.invalid",
      message: expect.stringContaining('view "files" scope'),
    });
  });

  it("checks transcript selection opt-in under the existing ui.view permission", async () => {
    const dir = join(await tempDir(), "selection-view");
    await scaffold({ dir, template: "panel-basic" });
    await writeFile(join(dir, "view.html"), "<html></html>");
    const view = { id: "notes", title: "Notes", entry: "view.html", acceptsTranscriptSelection: true };
    await editManifest(dir, (m) => {
      m.contributes = { views: [view] };
    });
    expect((await check(dir)).errors).toContainEqual(expect.objectContaining({ code: "permission.views-missing" }));

    await editManifest(dir, (m) => {
      m.permissions = [...(m.permissions ?? []), "ui.view"];
    });
    const valid = await check(dir);
    expect(valid.ok).toBe(true);
    expect(valid.manifest?.contributes?.views).toStrictEqual([view]);

    await editManifest(dir, (m) => {
      m.contributes.views[0].acceptsTranscriptSelection = null;
    });
    const invalid = await check(dir);
    expect(invalid.ok).toBe(false);
    expect(invalid.errors).toContainEqual({
      code: "manifest.invalid",
      message: expect.stringContaining('view "notes" acceptsTranscriptSelection must be a boolean'),
    });
  });

  it("warns when manifest.icon names a file that does not exist", async () => {
    const dir = join(await tempDir(), "iconless");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, (m) => {
      m.icon = "icon.png";
    });
    const missing = await check(dir);
    expect(missing.ok).toBe(true);
    expect(missing.warnings.map((w) => w.code)).toContain("icon.missing");

    await writeFile(join(dir, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const present = await check(dir);
    expect(present.warnings.map((w) => w.code)).not.toContain("icon.missing");
  });

  it("warns, without failing, when net.domains admits loopback or metadata hosts", async () => {
    const dir = join(await tempDir(), "localnet");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, (m) => {
      m.permissions = [...(m.permissions ?? []), "net.fetch"];
      m.net = { domains: ["api.example.com", "localhost", "169.254.169.254"] };
    });
    const result = await check(dir);
    expect(result.ok).toBe(true);
    const warning = result.warnings.find((w) => w.code === "net.local-domain");
    expect(warning?.message).toContain("localhost");
    expect(warning?.message).toContain("169.254.169.254");
    expect(warning?.message).not.toContain("api.example.com");

    await editManifest(dir, (m) => {
      m.net = { domains: ["api.example.com"] };
    });
    expect((await check(dir)).warnings.map((w) => w.code)).not.toContain("net.local-domain");
  });

  it.each(["Bad Id/../x", "con.notes"])("rejects a non-portable manifest id %j", async (id) => {
    const dir = join(await tempDir(), "badid");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, (m) => {
      m.id = id;
    });
    const result = await check(dir);
    expect(result.ok).toBe(false);
    expect(result.errors).toContainEqual({
      code: "manifest.invalid-id",
      message: expect.stringContaining("manifest.id"),
    });
  });

  it("flags project discovery separately from project creation", async () => {
    const dir = join(await tempDir(), "projects");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, m => { m.permissions = [...(m.permissions ?? []), "projects.read"]; });
    const warnings = async (source: string) => {
      await writeFile(join(dir, "main.js"), source);
      return (await check(dir)).warnings.filter(w => w.message.includes("projects.read")).map(w => w.code);
    };
    expect(await warnings("pi.project.create({path: '/x'});")).toContain("permission.unused");
    const used = await warnings("pi.projects.list();");
    expect(used).toContain("permission.high-risk");
    expect(used).not.toContain("permission.unused");
  });
  it("recognizes both auto-title methods independently of general rename", async () => {
    const dir = join(await tempDir(), "auto-title");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, m => { m.permissions = [...(m.permissions ?? []), "session.autoTitle"]; });
    for (const method of ["getAutoTitleContext", "setAutoTitle", "rename"]) {
      await writeFile(join(dir, "main.js"), `pi.session.${method}({});`);
      const warnings = (await check(dir)).warnings.filter(w => w.message.includes("session.autoTitle"));
      expect(warnings.some(w => w.code === "permission.high-risk")).toBe(true);
      expect(warnings.some(w => w.code === "permission.unused")).toBe(method === "rename");
    }
  });
  it("distinguishes artifact discovery from access to snapshot contents", async () => {
    const dir = join(await tempDir(), "artifacts");
    await scaffold({ dir, template: "panel-basic" });
    const grants = ["session.artifacts.read", "session.artifacts.preview"];
    await editManifest(dir, m => { m.permissions = [...(m.permissions ?? []), ...grants]; });
    const unused = async (source: string) => {
      await writeFile(join(dir, "main.js"), source);
      const result = await check(dir);
      expect(result.ok).toBe(true);
      const risks = result.warnings.find(w => w.code === "permission.high-risk");
      for (const grant of grants) expect(risks?.message).toContain(grant);
      return grants.filter(grant => result.warnings.some(w =>
        w.code === "permission.unused" && w.message.startsWith(`permission "${grant}"`)));
    };
    expect(await unused("pi.session.getActive();")).toEqual(grants);
    expect(await unused('pi.events.on("session:artifactsChanged", refresh);')).toEqual([grants[1]]);
    for (const method of ["list", "reveal", "preview", "saveAs"]) {
      const warnings = await unused(`pi.session.artifacts?.${method}(input);`);
      expect(warnings).toEqual(method === "list" || method === "reveal" ? [grants[1]] : []);
    }
  });
  it("reports independent high-risk history grants and never mistakes getActive for history", async () => {
    const dir = join(await tempDir(), "history");
    await scaffold({ dir, template: "panel-basic" });
    const grants = ["session.read.history", "session.update.all", "session.delete.all"];
    await editManifest(dir, (m) => {
      m.permissions = [...(m.permissions ?? []), ...grants];
    });
    await writeFile(join(dir, "main.js"), "pi.session.getActive(); pi.session.appendMessage(); pi.session.truncateFrom();");
    const result = await check(dir);
    expect(result.ok).toBe(true);
    const risks = result.warnings.find((w) => w.code === "permission.high-risk");
    for (const grant of grants) expect(risks?.message).toContain(grant);
    const unused = result.warnings.filter((w) => w.code === "permission.unused").map((w) => w.message).join(" ");
    expect(unused).toContain("session.read.history");
    expect(unused).not.toContain("session.update.all");
    expect(unused).not.toContain("session.delete.all");
  });

  it("treats agent.modelContext as an independent high-risk grant", async () => {
    expect(HIGH_RISK_PERMISSIONS).toContain("agent.modelContext");
    const dir = join(await tempDir(), "model-context");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, (m) => {
      m.permissions = [...(m.permissions ?? []), "agent.modelContext"];
      m.contributes = { ...(m.contributes ?? {}), modelContext: true };
    });
    const unused = await check(dir);
    expect(unused.warnings.find((w) => w.code === "permission.high-risk")?.message).toContain(
      "agent.modelContext",
    );
    expect(unused.warnings.some((w) => w.code === "permission.unused" && w.message.includes("agent.modelContext"))).toBe(true);

    await writeFile(join(dir, "main.js"), "export function onModelContext(input, { signal }) {}\n");
    const used = await check(dir);
    expect(used.warnings.find((w) => w.code === "permission.high-risk")?.message).toContain(
      "agent.modelContext",
    );
    expect(used.warnings.some((w) => w.code === "permission.unused" && w.message.includes("agent.modelContext"))).toBe(false);
  });
  it("treats background audio and websocket access as high risk", () => {
    for (const permission of [
      "net.fetch",
      "net.websocket",
      "fs.write",
      "fs.delete",
      "agent.prompt.inject",
      "agent.tool.register",
      "browser.cdp",
      "audio.capture.background",
    ]) {
      expect(HIGH_RISK_PERMISSIONS).toContain(permission);
    }
  });

  it("warns when background capability permissions are declared but never called", async () => {
    const dir = join(await tempDir(), "background-apis");
    await scaffold({ dir, template: "panel-basic" });
    await editManifest(dir, (m) => {
      m.permissions = [...(m.permissions ?? []), "audio.capture.background", "net.websocket"];
    });

    const result = await check(dir);
    expect(result.ok).toBe(true);
    const unused = result.warnings
      .filter((w) => w.code === "permission.unused")
      .map((w) => w.message);
    expect(unused.some((m) => m.includes('"audio.capture.background"'))).toBe(true);
    expect(unused.some((m) => m.includes("audio.openInput"))).toBe(true);
    expect(unused.some((m) => m.includes('"net.websocket"'))).toBe(true);
    expect(unused.some((m) => m.includes("net.websocket.connect"))).toBe(true);
    const highRisk = result.warnings.find((w) => w.code === "permission.high-risk");
    expect(highRisk?.message).toContain("audio.capture.background");
    expect(highRisk?.message).toContain("net.websocket");

    // Calling one hinted API clears that permission's hint and leaves the other.
    await writeFile(
      join(dir, "main.js"),
      "export async function onLoad() { await pi.audio.openInput({}); }\n",
      "utf8",
    );
    const called = (await check(dir)).warnings
      .filter((w) => w.code === "permission.unused")
      .map((w) => w.message);
    expect(called.some((m) => m.includes('"audio.capture.background"'))).toBe(false);
    expect(called.some((m) => m.includes('"net.websocket"'))).toBe(true);
  });
});
