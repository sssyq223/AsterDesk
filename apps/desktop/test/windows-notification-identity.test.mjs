import assert from "node:assert/strict";
import test from "node:test";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import * as fsSync from "node:fs";
import ts from "typescript";
import * as fs from "node:fs/promises";
import * as crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { registerWindowsNotificationIdentity } from "../electron/main/windows-notification-identity.ts";

function fixture() {
  const values = new Map(), calls = [];
  let failure = false;
  const execFile = (file, args, options, callback) => {
    calls.push({ file, args, options });
    if (failure) return callback(new Error("access denied"), "", "");
    if (args[0] === "query") {
      const value = values.get(args[3]);
      return value === undefined
        ? callback(Object.assign(new Error("missing"), { code: 1 }), "", "")
        : callback(null, `    ${args[3]}    REG_SZ    ${value}\r\n`, "");
    }
    assert.equal(args[0], "add");
    values.set(args[3], args[7]);
    callback(null, "", "");
  };
  const code = ts.transpileModule(readFileSync(new URL("../electron/main/windows-notification-identity.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  // Filesystem paths follow the test host; registry keys remain Windows strings.
  const mocks = { "node:child_process": { execFile }, "node:fs/promises": fs, "node:path": { join }, "node:crypto": crypto };
  new Function("require", "exports", code)(name => { assert.ok(name in mocks, name); return mocks[name]; }, exports);
  return { ...exports, calls, values, fail: () => { failure = true; } };
}

test("notification registration caches the PNG outside the portable build and repairs only owned metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "asterdesk-notification-identity-"));
  try {
    const iconSource = join(root, "portable & 中文 icon.png");
    const bytes = Buffer.from("synthetic PNG bytes at the filesystem boundary");
    await writeFile(iconSource, bytes);
    const options = { appId: "net.aiuo.asterdesk.test", displayName: "AsterDesk", iconSource, cacheDirectory: join(root, "profile", "notification-assets") };
    const f = fixture();
    f.values.set("CustomActivator", "preserved-registration");
    assert.equal(await f.registerWindowsNotificationIdentity(options), "updated");
    assert.deepEqual(await readFile(f.values.get("IconUri")), bytes);
    assert.ok(f.values.get("IconUri").startsWith(options.cacheDirectory));
    assert.equal(f.values.get("DisplayName"), "AsterDesk");
    assert.equal(f.values.get("CustomActivator"), "preserved-registration");
    const addCount = f.calls.filter(call => call.args[0] === "add").length;
    assert.equal(await f.registerWindowsNotificationIdentity(options), "ready");
    assert.equal(f.calls.filter(call => call.args[0] === "add").length, addCount);
    await rm(f.values.get("IconUri"));
    assert.equal(await f.registerWindowsNotificationIdentity(options), "ready");
    assert.deepEqual(await readFile(f.values.get("IconUri")), bytes, "missing cache is repaired");
    const previous = f.values.get("IconUri");
    await writeFile(iconSource, Buffer.from("updated logo"));
    assert.equal(await f.registerWindowsNotificationIdentity(options), "updated");
    assert.notEqual(f.values.get("IconUri"), previous, "new artwork changes the shell cache URI");
    assert.ok(f.calls.every(call => call.options.windowsHide && call.options.timeout > 0 && !call.options.shell));
    assert.ok(f.calls.every(call => call.args[1] === `HKCU\\Software\\Classes\\AppUserModelId\\${options.appId}`));
    f.fail();
    await assert.rejects(f.registerWindowsNotificationIdentity(options), /access denied/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("packaged startup registers a persistent PNG through the real Windows boundary and leaves no test identity", { skip: process.platform !== "win32" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "asterdesk-notification-registry-"));
  const appId = `net.aiuo.asterdesk.header-test.${process.pid}.${crypto.randomUUID()}`;
  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${appId}`;
  const reg = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  const runFile = promisify(execFile);
  const identity = { appId, displayName: "AsterDesk header test", iconSource: fileURLToPath(new URL("../build/notification-icon.png", import.meta.url)), cacheDirectory: join(root, "cache 中文") };
  try {
    await copyFile(identity.iconSource, join(root, "notification-icon.png"));
    const brandingCode = ts.transpileModule(readFileSync(new URL("../electron/main/notification-branding.ts", import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const branding = {};
    const profile = join(root, "profile 中文");
    const boundary = {
      electron: { app: { isPackaged: true, getPath: () => profile } },
      "node:fs": fsSync, "node:path": win32,
      "@asterdesk/shared": { APP_ID: appId, APP_NAME: identity.displayName },
      "./windows-notification-identity": { registerWindowsNotificationIdentity },
    };
    new Function("require", "exports", "process", brandingCode)(name => {
      assert.ok(name in boundary, name);
      return boundary[name];
    }, branding, { platform: "win32", resourcesPath: root });
    assert.equal(await branding.ensureWindowsNotificationAssets(true), "skipped");
    assert.equal(await branding.ensureWindowsNotificationAssets(false), "updated");
    const { stdout } = await runFile(reg, ["query", key, "/v", "IconUri"], { windowsHide: true });
    const iconPath = stdout.trim().split(/\r?\n/).at(-1).replace(/^\s*IconUri\s+REG_SZ\s+/, "");
    assert.ok(iconPath.startsWith(profile));
    assert.deepEqual(await readFile(iconPath), await readFile(identity.iconSource));
    assert.equal(await branding.ensureWindowsNotificationAssets(false), "ready");
  } finally {
    try {
      await runFile(reg, ["delete", key, "/f"], { windowsHide: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
