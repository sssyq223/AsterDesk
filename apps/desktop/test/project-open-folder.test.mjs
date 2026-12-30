import { readMainModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";

const read = (relativePath) =>
  readFile(new URL(relativePath, import.meta.url), "utf8");

const [protocolSource, apiSource, mainSource] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../src/lib/api.ts"),
  readMainModule("ipc/workspace-ipc.ts"),
]);

test("open-folder is exposed as a project-only IPC action", () => {
  assert.match(
    protocolSource,
    /projectOpenFolder:\s*"asterdesk\/project\/openFolder"/,
  );
  assert.doesNotMatch(protocolSource, /sessionOpenFolder/);
  assert.match(
    apiSource,
    /openProjectFolder:\s*\(path: string\)[\s\S]*?IPC\.invoke\.projectOpenFolder, path/,
  );
  assert.doesNotMatch(apiSource, /openSessionFolder/);
});

test("main opens only a registered project directory", () => {
  const start = mainSource.indexOf("handle(IPC.invoke.projectOpenFolder");
  const end = mainSource.indexOf("handle(IPC.invoke.projectOpen,", start);
  const handler = mainSource.slice(start, end);

  assert.ok(start >= 0 && end > start, "project open-folder handler should exist");
  assert.match(handler, /host\.call\("projects\.list"\)/);
  assert.match(handler, /const projectPath = localFolder\(requestedPath\)/);
  assert.match(handler, /projectIdentity\(candidate\) === projectPath/);
  assert.match(handler, /ErrorCodes\.INVALID_ARGUMENT/);
  assert.match(handler, /ErrorCodes\.NOT_FOUND/);
  assert.match(handler, /statSync\(projectPath\)\.isDirectory\(\)/);
  assert.match(handler, /shell\.openPath\(stripWinLongPrefix\(projectPath\)\)/);
  assert.match(handler, /return \{ ok: true, path: projectPath \}/);
});

test("open-folder normalizes local identities and denies unknown or remote paths before local I/O", async () => {
  // Run the production handler and identity helpers, replacing only Host, filesystem and shell edges.
  const helpers = ["isRemote", "localFolder", "projectIdentity"].map(name => {
    const start = mainSource.indexOf(`function ${name}(`);
    const end = mainSource.indexOf("\n}", start) + 2;
    assert.ok(start >= 0 && end > start, `${name} must exist`);
    return mainSource.slice(start, end);
  }).join("\n");
  const handler = mainSource.match(/handle\(IPC\.invoke\.projectOpenFolder, ([\s\S]*?)\n  \}\);/);
  assert.ok(handler, "project open-folder handler must exist");
  const directory = resolve("folder fixture");
  const opaque = "remote-project:fixture";
  let projects = [{ path: directory }];
  let exists = true;
  let isDirectory = true;
  let openError = "";
  const probes = [];
  const opened = [];
  const host = { async call(method) {
    assert.equal(method, "projects.list");
    return { projects };
  } };
  const open = new Function("resolve", "host", "ErrorCodes", "existsSync", "statSync", "shell", "stripWinLongPrefix",
    stripTypeScriptTypes(helpers + "\nconst handler = (" + handler[1] + "\n});") + "\nreturn handler;")(
    resolve, host, ErrorCodes,
    path => { probes.push(path); return exists; },
    path => { probes.push(path); return { isDirectory: () => isDirectory }; },
    { async openPath(path) { opened.push(path); return openError; } },
    path => path.replace(/^\\\\\?\\/, ""),
  );
  assert.deepEqual(await open(`  ${directory}/../folder fixture  `), { ok: true, path: directory });
  assert.deepEqual(opened, [directory]);
  probes.length = 0;
  await assert.rejects(open(" "), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  await assert.rejects(open(resolve("unregistered")), { errorCode: ErrorCodes.NOT_FOUND });
  projects = [{ path: opaque }];
  await assert.rejects(open(opaque), { code: "UNSUPPORTED" });
  await assert.rejects(open("REMOTE-PROJECT:fixture"), { code: "UNSUPPORTED" });
  await assert.rejects(open(resolve(opaque)), { errorCode: ErrorCodes.NOT_FOUND },
    "an opaque registered identity must not authorize a same-named local directory");
  assert.deepEqual(probes, [], "denied identities must not reach local filesystem probes");
  assert.deepEqual(opened, [directory]);
  projects = [{ path: directory }];
  exists = false;
  await assert.rejects(open(directory), { errorCode: ErrorCodes.NOT_FOUND });
  exists = true;
  isDirectory = false;
  await assert.rejects(open(directory), { errorCode: ErrorCodes.NOT_FOUND });
  assert.deepEqual(opened, [directory], "missing paths and files must not reach the shell");
  isDirectory = true;
  openError = "fixture shell failure";
  await assert.rejects(open(directory), /fixture shell failure/);
});
