import {
  readAppSourceSync,
  readMainModuleSync,
  readMainSourceSync,
} from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  MCP_CONTROL_BLOCKED_CHANNEL_KEYS,
  MCP_CONTROL_CATALOG_CHANNEL_KEYS,
  createMcpControlOperations,
} = await import("../electron/main/mcp-control.ts");

const main = readMainSourceSync();
const startup = readMainModuleSync("bootstrap/startup.ts");
const shutdown = readMainModuleSync("bootstrap/shutdown.ts");
const pluginIpc = readMainModuleSync("ipc/plugin-ipc.ts");
const workspaceIpc = readMainModuleSync("ipc/workspace-ipc.ts");
const extensionIpc = readMainModuleSync("agent-extensions-ipc.ts");
const app = readAppSourceSync();
const api = readFileSync(join(desktopRoot, "src/lib/api.ts"), "utf8");
const protocol = readFileSync(
  join(desktopRoot, "../../packages/shared/src/protocol.ts"),
  "utf8",
);

function ipcInvokeKeys(source) {
  const block = source.match(/invoke:\s*\{([\s\S]*?)\n  \},/)?.[1] ?? "";
  return [...block.matchAll(/^\s+([A-Za-z0-9_]+):/gm)].map((match) => match[1]);
}

test("the optional MCP control server reuses IPC and synchronizes renderer state", () => {
  assert.match(startup, /const invokeIpc = registerIpc\(\)/);
  assert.match(startup, /process\.env\.ASTERDESK_MCP_CONTROL === "1"/);
  assert.match(startup, /channels: IPC\.invoke/);
  assert.match(startup, /version: APP_VERSION/);
  assert.match(startup, /mcpControlRendererEvent/);
  assert.match(startup, /process\.env\.ASTERDESK_MCP_PORT/);
  assert.match(shutdown, /getMcpControl\(\)\?\.stop\(\)/);
  assert.match(api, /projectPath\?: string \| null/);
  assert.match(api, /selectSessionId\?: string/);
  assert.match(app, /event\.projectPath/);
  assert.match(app, /event\.selectSessionId/);
  assert.match(app, /openProjectPath\(event\.projectPath\)/);
});

test("native picker handlers and secret-write channels stay out of the MCP catalog", () => {
  const pickerKeys = [];
  for (const source of [pluginIpc, workspaceIpc, extensionIpc]) {
    const file = ts.createSourceFile("ipc.ts", source, ts.ScriptTarget.Latest, true);
    const visit = (node) => {
      if (ts.isCallExpression(node) && /^(?:handle|handleWithEvent)$/.test(node.expression.getText(file))) {
        const key = node.arguments[0]?.getText(file).match(/^IPC\.invoke\.([A-Za-z0-9_]+)$/)?.[1];
        // Inspect only this callback: declarations between registrations belong to neither.
        const callback = node.arguments[1]?.getText(file) ?? "";
        if (key && callback.includes("showOpenDialog")) pickerKeys.push(key);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  assert.ok(pickerKeys.includes("pluginLoadDev"));
  assert.ok(pickerKeys.includes("projectOpen"));

  const catalog = new Set(MCP_CONTROL_CATALOG_CHANNEL_KEYS);
  // Interactive chat recovery owns a picker through its helper, outside registration.
  assert.match(workspaceIpc, /const recoverChatRef = createSessionLinkRecovery\(\{[\s\S]*?chooseDirectory:[\s\S]*?dialog\.showOpenDialog\(/);
  assert.match(workspaceIpc, /IPC\.invoke\.fsResolveRef,[\s\S]*?assertMainWindowSender\(event\);[\s\S]*?const only = input\.only === "directory" \? "directory" : "file";[\s\S]*?return recoverChatRef\(ref, input\.sessionId, input\.interactive === true, only\)/);
  assert.equal(catalog.has("fsResolveRef"), false, "interactive chat recovery must stay excluded");
  const invokeKeys = new Set(ipcInvokeKeys(protocol));
  for (const key of pickerKeys) {
    assert.equal(catalog.has(key), false, `${key} is a native picker`);
  }
  for (const key of MCP_CONTROL_BLOCKED_CHANNEL_KEYS) {
    assert.equal(catalog.has(key), false, `${key} must stay excluded`);
    assert.equal(invokeKeys.has(key), true, `${key} must remain an IPC channel`);
  }
  for (const key of MCP_CONTROL_CATALOG_CHANNEL_KEYS) {
    assert.equal(invokeKeys.has(key), true, `${key} is not an IPC.invoke channel`);
  }
  const channels = Object.fromEntries(
    MCP_CONTROL_CATALOG_CHANNEL_KEYS.map((key) => [key, `asterdesk/${key}`]),
  );
  channels.pluginLoadDev = "asterdesk/plugin/loadDev";
  channels.secretsSet = "asterdesk/secrets/set";
  channels.providersCreate = "asterdesk/providers/create";
  const live = createMcpControlOperations(channels);
  assert.equal(live.some((operation) => operation.id === "plugin/loadDev"), false);
  assert.equal(live.some((operation) => operation.id === "providers/create"), false);
  assert.equal(live.find((operation) => operation.id === "session/configure")?.risk, "dangerous");
});
