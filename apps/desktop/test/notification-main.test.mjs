import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import ts from "typescript";
import * as i18n from "@asterdesk/i18n";
import * as shared from "@asterdesk/shared";

function load(file, mocks, processMock = process) {
  const js = ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  new Function("require", "exports", "process", js)(name => {
    assert.ok(name in mocks, `Unexpected dependency: ${name}`);
    return mocks[name];
  }, exports, processMock);
  return exports;
}

const { taskNotificationNotice } = load("../electron/main/task-notification-copy.ts", { "@asterdesk/i18n": i18n });
const task = { id: "n", kind: "task.completed", sessionId: "s", sessionTitle: "$& Session", turnId: "t", createdAt: "2026-11-20T00:00:00Z" };
for (const locale of ["zh-CN", "en"]) {
  test(`${locale}: Main formats outcomes, reports and safe failures from the UI catalogs`, () => {
    const labels = i18n.catalogs[locale].notifications;
    const completed = taskNotificationNotice(task, locale);
    assert.equal(completed.title, task.sessionTitle);
    assert.equal(completed.body, labels.completedBody);
    assert.equal(completed.kind, "task");
    assert.equal(completed.sessionId, "s");
    const failed = taskNotificationNotice({ ...task, kind: "task.failed", errorCode: "NETWORK_ERROR" }, locale);
    assert.ok(failed.body.includes(i18n.catalogs[locale].errors.NETWORK_ERROR));
    assert.ok(!failed.body.includes("NETWORK_ERROR"));
    for (const errorCode of ["UNKNOWN_CODE", "errors.NETWORK_ERROR", "<private payload>"]) {
      assert.equal(taskNotificationNotice({ ...task, kind: "task.failed", errorCode }, locale).body, labels.failedBody);
    }
    const report = taskNotificationNotice({ ...task, assistantReport: {} }, locale);
    assert.equal(report.title, labels.assistantReport);
    assert.equal(report.body, labels.assistantReportBody);
    assert.equal(taskNotificationNotice({ ...task, readAt: "now" }, locale), null);
    assert.equal(taskNotificationNotice({ ...task, kind: "memory.pending" }, locale), null);
  });
}

function brandingFixture(options = {}) {
  const writes = [], directories = [], registrations = [];
  const processMock = { platform: options.platform ?? "win32", resourcesPath: "C:\\AsterDesk\\resources", execPath: "C:\\AsterDesk\\AsterDesk.exe", env: options.isolated ? { ASTERDESK_DATA_DIR: "test-profile" } : {} };
  const exported = load("../electron/main/notification-branding.ts", {
    "@asterdesk/shared": shared,
    "./windows-notification-identity": { registerWindowsNotificationIdentity: async input => {
      registrations.push(input);
      if (options.registryFailure) throw new Error("registration unavailable");
      return "updated";
    } },
    "node:path": win32,
    "node:fs": { existsSync: path => path.endsWith(".lnk") ? !!options.link : !(options.missingHeader && path.endsWith("notification-icon.png")), mkdirSync: path => directories.push(path) },
    electron: {
      app: { isPackaged: options.packaged !== false, getPath: () => "C:\\Profile\\AppData", getAppPath: () => "C:\\Source" },
      shell: {
        readShortcutLink: () => options.link,
        writeShortcutLink: (...args) => { writes.push(args); if (options.throws) throw new Error("denied"); return options.writeResult !== false; },
      },
    },
  }, processMock);
  return { ...exported, ensureWindowsNotificationShortcut: () => exported.ensureWindowsNotificationShortcut(!!options.isolated),
    ensureWindowsNotificationAssets: () => exported.ensureWindowsNotificationAssets(!!options.isolated), writes, directories, registrations, processMock };
}

test("production Windows registration uses the application icon and stable AppUserModelID", () => {
  const f = brandingFixture({ link: { target: "old-build", icon: "", appUserModelId: "" } });
  assert.equal(f.ensureWindowsNotificationShortcut(), "updated");
  const [path, operation, link] = f.writes[0];
  assert.ok(path.endsWith("Start Menu\\Programs\\AsterDesk.lnk"));
  assert.equal(operation, "update");
  assert.equal(link.target, f.processMock.execPath);
  assert.equal(link.appUserModelId, shared.APP_ID);
  assert.equal(link.icon, f.applicationIconPath());
  assert.equal(link.iconIndex, 0);
  assert.equal(brandingFixture({ link }).ensureWindowsNotificationShortcut(), "ready");
  // Normal startup exports the resolved profile to child processes too.
  const normal = brandingFixture();
  normal.processMock.env.ASTERDESK_DATA_DIR = "resolved-production-profile";
  assert.equal(normal.ensureWindowsNotificationShortcut(), "updated");
});

test("isolated/dev/non-Windows instances do not change production shortcuts; failures are observable", () => {
  for (const options of [{ isolated: true }, { packaged: false }, { platform: "darwin" }]) {
    const f = brandingFixture(options);
    assert.equal(f.ensureWindowsNotificationShortcut(), "skipped");
    assert.equal(f.writes.length, 0);
    assert.equal(f.directories.length, 0);
  }
  assert.equal(brandingFixture({ throws: true }).ensureWindowsNotificationShortcut(), "failed");
  assert.equal(brandingFixture({ writeResult: false }).ensureWindowsNotificationShortcut(), "failed");
  const f = brandingFixture();
  assert.equal(f.ensureWindowsNotificationShortcut(), "updated");
  assert.equal(f.writes[0][1], "create");
});

test("production notification header assets register a persistent PNG while shell icons remain ICO", async () => {
  const f = brandingFixture();
  assert.equal(await f.ensureWindowsNotificationAssets(), "updated");
  assert.deepEqual(f.registrations, [{ appId: shared.APP_ID, displayName: shared.APP_NAME,
    iconSource: "C:\\AsterDesk\\resources\\notification-icon.png",
    cacheDirectory: "C:\\Profile\\AppData\\notification-assets" }]);
  assert.ok(f.applicationIconPath().endsWith("app-icon.ico"));
  for (const options of [{ isolated: true }, { packaged: false }, { platform: "darwin" }]) {
    const skipped = brandingFixture(options);
    assert.equal(await skipped.ensureWindowsNotificationAssets(), "skipped");
    assert.deepEqual(skipped.registrations, []);
  }
  assert.equal(await brandingFixture({ missingHeader: true }).ensureWindowsNotificationAssets(), "failed");
  assert.equal(await brandingFixture({ registryFailure: true }).ensureWindowsNotificationAssets(), "failed");
});


test("ordinary assistant reply counters never create native completion banners",()=>{
 assert.equal(taskNotificationNotice({...task,assistantReply:true},"zh-CN"),null);
});
