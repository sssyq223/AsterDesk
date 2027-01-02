import {
  readMainModuleSync,
  readMainSourceSync,
  readPluginsSourceSync,
  readSharedTypesSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { transformWithEsbuild } from "vite";
import * as shared from "@asterdesk/shared";
import * as sdk from "@asterdesk/plugin-sdk";
import { catalogs } from "@asterdesk/i18n";
import { PERMISSION_RISK } from "../src/features/plugins/model.ts";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const repoRoot = join(desktopRoot, "..", "..");

const mainSrc = readMainSourceSync();
const pluginIpcSrc = readMainModuleSync("ipc/plugin-ipc.ts");
const runtimeSrc = readFileSync(
  join(desktopRoot, "electron/main/plugin-runtime.ts"),
  "utf8",
);
const pluginsUiSrc = readPluginsSourceSync();
const sharedTypesSrc = readSharedTypesSourceSync();
const protocolSrc = readFileSync(
  join(repoRoot, "packages/shared/src/protocol.ts"),
  "utf8",
);

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const runtimeModule = await import("../electron/main/plugin-runtime.ts");
const { code: ipcCode } = await transformWithEsbuild(pluginIpcSrc, "plugin-ipc.ts", {
  loader: "ts", format: "cjs", target: "node22",
});
const dependencies = {
  "../plugin-composer-transforms": await import("../electron/main/plugin-composer-transforms.ts"),
  electron: { dialog: {} },
  "@asterdesk/shared": shared,
  "@asterdesk/plugin-sdk": sdk,
  "../../shared/live-voice-plugin": await import("../electron/shared/live-voice-plugin.ts"),
  "@asterdesk/plugin-devkit": {},
  "../browser-host": { BROWSER_PLUGIN_ID: "pi.browser" },
  "../runtime/expert-supervisor": {},
  "../plugin-runtime": runtimeModule,
  "../plugin-view-host": { PluginViewHost: class {} },
};
const ipcModule = { exports: {} };
new Function("require", "module", "exports", ipcCode)((name) => {
  assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
  return dependencies[name];
}, ipcModule, ipcModule.exports);

function legacyPluginFixture(t) {
  const path = mkdtempSync(join(tmpdir(), "asterdesk-plugin-identity-"));
  const legacyId = "legacy-plugin";
  const writeManifest = (id, permissions = []) => writeFileSync(join(path, "manifest.json"), JSON.stringify({
    schemaVersion: 1, id, name: "Legacy Plugin", version: "1.0.0", main: "main.js", permissions,
  }));
  writeManifest(legacyId);
  writeFileSync(join(path, "main.js"), "module.exports = {};");
  const reloads = [];
  const runtime = new runtimeModule.PluginRuntime({
    hostEntry: join(desktopRoot, "electron/main/plugin-host-process.mjs"),
    spawnProcess({ entry }) {
      const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
      return {
        postMessage: (message) => { if (child.connected) child.send(message); },
        onMessage: (handler) => child.on("message", handler),
        onExit: (handler) => child.on("exit", (exitCode) => handler(exitCode ?? 0)),
        kill: () => child.kill(),
      };
    },
    onPluginReloaded: (event) => reloads.push(event),
  });
  t.after(async () => {
    await runtime.disposeAll();
    rmSync(path, { recursive: true, force: true });
  });
  const row = { id: legacyId, path, permissions: [], source: "dev" };
  const handlers = new Map();
  ipcModule.exports.registerPluginIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({ async call(method, params) {
      if (method === "plugins.list") return { plugins: [row] };
      if (method === "plugins.enable") return { plugin: params.id === row.id ? row : null };
      throw new Error(`Unexpected Host call: ${method}`);
    } }),
    plugins: runtime,
    logger: { app() {} },
    sendToRenderer() {},
  });
  return { runtime, row, reloads, writeManifest, invoke: (key, arg) => handlers.get(shared.IPC.invoke[key])(arg) };
}

const explicitGrants = ["session.read.history", "session.update.all", "session.delete.all", "projects.read", "session.autoTitle",
  "agent.expert", "net.anyHost", "session.artifacts.read", "session.artifacts.preview",
  "agent.run", "agent.run.project", "agent.run.project.write"];

test("explicit grants have high-risk labels and explanations distinct from visible excerpts", () => {
  for (const key of explicitGrants) {
    assert.ok(sdk.PLUGIN_PERMISSIONS.includes(key));
    assert.equal(PERMISSION_RISK[key], "high");
    for (const [locale, { plugins }] of Object.entries(catalogs)) {
      for (const copy of [plugins.permissions, plugins.permissionHelp]) {
        assert.ok(copy[key]?.trim(), locale + " " + key);
        assert.notEqual(copy[key], copy["session.read.all"]);
      }
    }
  }
});

test("artifact path and snapshot consent have distinct explanations in each locale", () => {
  for (const [locale, { plugins }] of Object.entries(catalogs)) {
    for (const copy of [plugins.permissions, plugins.permissionHelp]) {
      assert.notEqual(copy["session.artifacts.read"], copy["session.artifacts.preview"], locale);
    }
  }
});

test("auto-title review names both excerpt limits in every locale", () => {
  for (const [locale, { plugins }] of Object.entries(catalogs)) {
    const help = plugins.permissionHelp["session.autoTitle"];
    assert.match(help, /1000/, locale);
    assert.match(help, /500/, locale);
  }
});

test("enabling a legacy plugin with new explicit declarations keeps the prior grants until review", async (t) => {
  const { runtime, row, writeManifest, invoke } = legacyPluginFixture(t);
  row.permissions = ["project.create", "session.read.all", "session.read.own", "session.update.own", "session.delete.own"];
  writeManifest(row.id, [...row.permissions, ...explicitGrants]);
  await invoke("pluginEnable", row.id);
  assert.deepEqual(runtime.getLoaded(row.id).permissions, new Set(row.permissions));
  const { review } = await invoke("pluginReload", row.id);
  assert.deepEqual(new Set(review.addedPermissions), new Set(explicitGrants));
  assert.deepEqual(runtime.getLoaded(row.id).permissions, new Set(row.permissions));
});

test("a registered legacy development plugin activates and reloads with its exact identity", async (t) => {
  const { runtime, row, reloads, writeManifest, invoke } = legacyPluginFixture(t);
  await invoke("pluginEnable", row.id);
  assert.equal(runtime.getLoaded(row.id)?.manifest.id, row.id);
  await invoke("pluginReload", row.id);
  assert.equal(runtime.getLoaded(row.id)?.manifest.id, row.id);
  await runtime.reloadDevPlugin(row.id);
  assert.equal(reloads.at(-1)?.ok, true);
  assert.equal(runtime.getLoaded(row.id)?.manifest.id, row.id);

  writeManifest("other.valid");
  await runtime.reloadDevPlugin(row.id);
  assert.equal(reloads.at(-1)?.ok, false);
  assert.match(reloads.at(-1)?.message, /manifest\.id.*registered/);
  assert.equal(runtime.getLoaded("other.valid"), undefined);
  assert.equal(runtime.getLoaded(row.id)?.manifest.id, row.id);
});

test("an unknown legacy ID and changed registered manifests are rejected before loading", async (t) => {
  const { runtime, row, writeManifest, invoke } = legacyPluginFixture(t);
  await assert.rejects(runtime.loadFromPath(row.path, []), /PLUGIN_INVALID: manifest\.id/);
  assert.throws(() => runtimeModule.readDevPluginDeclaration(row.path), /PLUGIN_INVALID: manifest\.id/);
  for (const id of ["other-legacy", "other.valid"]) {
    writeManifest(id);
    await assert.rejects(invoke("pluginEnable", row.id), /PLUGIN_INVALID: manifest\.id.*registered/);
    await assert.rejects(invoke("pluginReload", row.id), /PLUGIN_INVALID: manifest\.id.*registered/);
    await assert.rejects(invoke("pluginReloadConfirm", { id: row.id, grantedPermissions: [] }), /PLUGIN_INVALID: manifest\.id.*registered/);
    assert.equal(runtime.getLoaded(id), undefined);
  }
});

function slice(source, from, to) {
  const start = source.indexOf(from);
  assert.ok(start >= 0, `${from} missing`);
  const end = to === undefined ? source.length : source.indexOf(to, start);
  assert.ok(end > start, `${to} missing after ${from}`);
  return source.slice(start, end);
}

test("choosing a dev plugin folder reports a review instead of loading it", () => {
  const pick = slice(
    mainSrc,
    "handle(IPC.invoke.pluginLoadDev,",
    "IPC.invoke.pluginLoadDevConfirm",
  );
  assert.match(pick, /return \{ canceled: false, review: reviewFor\(result\.filePaths\[0\], "load"\) \}/);
  // The folder picker must not load: the answer is what loads it.
  assert.doesNotMatch(pick, /loadFromPath/);
  assert.doesNotMatch(pick, /plugins\.watchDevPlugin/);
  // Nor may it register the plugin before the user has seen the declaration.
  assert.doesNotMatch(pick, /plugins\.loadDev"/);

  const confirm = slice(
    mainSrc,
    "IPC.invoke.pluginLoadDevConfirm",
    "handle(IPC.invoke.pluginReload,",
  );
  assert.match(confirm, /const loaded = await loadDevPlugin\(path, granted, "loadDev"\)/);
  assert.match(confirm, /grantedPermissions/);
});

test("the template scaffold writes files and then asks the same question", () => {
  const create = slice(mainSrc, "IPC.invoke.pluginCreateFromTemplate", "\n  handle(IPC.invoke.pluginInstallFromPath,");
  assert.match(create, /const created = await scaffold\(\{ dir, template \}\)/);
  assert.match(create, /review: reviewFor\(dir, "load"\)/);
  assert.doesNotMatch(create, /loadFromPath/);
  assert.doesNotMatch(create, /watchDevPlugin/);
});

test("an approved load registers the folder with exactly what was accepted", () => {
  const loader = slice(pluginIpcSrc, "const loadDevPlugin = async (", "/** A development plugin folder as a review");
  // The persisted row and the hot reload watcher must use the same approval.
  assert.match(loader, /"plugins\.loadDev", \{ path, grantedPermissions \}/);
  assert.match(loader, /await plugins\.loadFromPath\(path, grantedPermissions, \{ development: true, legacyRegisteredId \}\)/);
  assert.match(loader, /if \(loaded\.plugin\?\.id\) plugins\.watchDevPlugin\(loaded\.plugin\.id\)/);
  assert.ok(
    loader.indexOf("plugins.loadDev\"") < loader.indexOf("loadFromPath"),
    "the registry row is rewritten before the load",
  );
  assert.ok(
    loader.indexOf("loadFromPath") < loader.indexOf("watchDevPlugin"),
    "the approval is recorded only after the plugin loaded under it",
  );
});

test("a widening reload is answered in the renderer, never applied on its own", () => {
  const reload = slice(
    mainSrc,
    "handle(IPC.invoke.pluginReload,",
    "handle(\n    IPC.invoke.pluginReloadConfirm",
  );
  // The review names the file scope as well as permission names: a new glob is
  // asking for more, exactly like a new permission.
  assert.match(reload, /const \{ added, widened \} = beyondApproval\(id, plugin\.path\)/);
  assert.match(reload, /if \(added\.length \|\| widened\.length\) \{/);
  assert.match(reload, /review: reviewFor\(plugin\.path, "reload", \[\.\.\.added, \.\.\.widened\], plugin\.id\)/);
  assert.ok(
    reload.indexOf("beyondApproval(") < reload.indexOf("loadFromPath("),
    "the approval check precedes the load",
  );
  // A plugin already running under the current approval reloads straight away:
  // the common loop (edit, save, reload) must not become a dialog.
  assert.ok(
    reload.indexOf("return {\n          plugin,") < reload.indexOf("loadFromPath("),
    "the review returns before the direct load path",
  );

  const confirm = slice(
    mainSrc,
    "IPC.invoke.pluginReloadConfirm",
    "// Scaffold a starter plugin",
  );
  // The path comes from the host's own registry, never from the renderer.
  assert.match(confirm, /const listed = await host\.call<\{ plugins: any\[\] \}>\("plugins\.list"\)/);
  assert.doesNotMatch(confirm, /input\?\.path/);
  assert.match(confirm, /const loaded = await loadDevPlugin\(plugin\.path, granted, "reload", plugin\.id\)/);
});

test("the approval record is what a reload is measured against", () => {
  const approval = slice(runtimeSrc, "devApproval(pluginId: string)", "\n  /** Stop every watch");
  assert.match(approval, /const dev = this\.devPlugins\.get\(pluginId\)/);
  assert.match(approval, /return dev \? \{ permissions: \[\.\.\.dev\.permissions\], fs: dev\.fs \} : null/);

  const beyond = slice(pluginIpcSrc, "const beyondApproval = (", "handle(IPC.invoke.pluginLoadDev,");
  // No record means this session never reviewed it: the load itself is the
  // review, so everything counts as new.
  assert.match(beyond, /if \(!approval\) \{/);
  assert.match(beyond, /return \{ declared, added: declared\.permissions, widened: \[\] as string\[\] \}/);
  assert.match(beyond, /widened: widenedFsScope\(approval\.fs, declared\.fs\)/);
  assert.match(runtimeSrc, /export function widenedFsScope\(ceiling: PluginFsPolicy, next: PluginFsPolicy\): string\[\]/);

  // The declaration is read from disk and validated, so a broken manifest is
  // refused before a review can offer it.
  const declaration = slice(runtimeSrc, "export function readDevPluginDeclaration", "\n}\n");
  assert.match(declaration, /PLUGIN_INVALID: manifest\.json missing/);
  assert.match(declaration, /const validated = validateManifest\(raw, \{ legacyRegisteredId \}\)/);
  assert.match(declaration, /if \(!validated\.ok \|\| !validated\.manifest\)/);
});

test("the refusal names an action that exists", () => {
  const reload = slice(runtimeSrc, "async reloadDevPlugin(", "\n  async invokePanelBridge");
  assert.match(reload, /PERMISSION_DENIED: manifest now requests/);
  // The old text pointed at a folder picker that reviewed nothing.
  assert.doesNotMatch(reload, /load the plugin again to review/);
  assert.match(reload, /reload it from the Plugins page to review/);
  // The hard refusal itself is unchanged: hot reload still cannot widen.
  assert.ok(
    reload.indexOf("PERMISSION_DENIED") < reload.indexOf("this.loadFromPath"),
    "the permission check must precede the load",
  );
});

test("the renderer holds the declaration until the user answers", () => {
  assert.match(pluginsUiSrc, /const \[pendingReview, setPendingReview\] = useState<PluginPermissionReview \| null>\(null\)/);
  const loadDev = slice(pluginsUiSrc, "const loadDev = () =>", "// A pi CLI extension becomes a development plugin");
  assert.match(loadDev, /const result = await api\.loadDevPlugin\(\)/);
  assert.match(loadDev, /if \(result\.canceled \|\| !result\.review\) return/);
  assert.match(loadDev, /setPendingReview\(result\.review\)/);
  assert.doesNotMatch(loadDev, /loadDevDone/);

  const reload = slice(pluginsUiSrc, "const reloadPlugin = (id: string) =>", "const installPackage = () =>");
  assert.match(reload, /if \(result\.review\) \{/);
  assert.match(reload, /setPendingReview\(result\.review\)/);

  const confirm = slice(pluginsUiSrc, "const confirmReview = async () =>", "const overflowActions = [");
  assert.match(confirm, /await api\.confirmReloadPlugin\(\{/);
  assert.match(confirm, /await api\.confirmLoadDevPlugin\(\{/);
  assert.match(confirm, /grantedPermissions: review\.permissions/);

  // One permission list for both reviews: the risk tiers and labels live in a
  // single component, so the two flows cannot disagree about what is risky.
  assert.match(pluginsUiSrc, /function PermissionGroups\(/);
  const dialogs = slice(pluginsUiSrc, "export function PluginDialogs(", "\n/* ");
  assert.equal(
    dialogs.match(/<PermissionGroups/g)?.length,
    2,
    "both the install review and the development review render the shared list",
  );
  assert.match(dialogs, /plugins\.devReviewTitle/);
  assert.match(dialogs, /plugins\.devReviewNewTitle/);
  assert.match(dialogs, /t\("plugins\.devReviewAccept"\)/);
});

test("the review contract is shared, not re-declared on each side", () => {
  assert.match(sharedTypesSrc, /export type PluginPermissionReview = \{/);
  assert.match(sharedTypesSrc, /kind: "load" \| "reload"/);
  assert.match(protocolSrc, /pluginLoadDevConfirm: "asterdesk\/plugin\/loadDevConfirm"/);
  assert.match(protocolSrc, /pluginReloadConfirm: "asterdesk\/plugin\/reloadConfirm"/);
});
