import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { transformWithEsbuild } from "vite";
const transform = (source, options) => transformWithEsbuild(source, "activity-label-test.ts", options);

const root = new URL("../../../", import.meta.url);
const read = (p) => readFile(new URL(p, root), "utf8");

test("desktop activity labels preserve concrete Bash actions and content search", async () => {
  const source = await read("apps/desktop/src/features/chat/transcript/ActivityGroup.tsx");
  const start = source.indexOf("function activityToolLabel(");
  const end = source.indexOf("function toolBatchLabels(", start);
  assert.ok(start >= 0 && end > start);
  const functionSource = source.slice(start, end);
  assert.match(source, /getBashTaskAction,[\s\S]*from "\.\.\/\.\.\/\.\.\/lib\/tool-display"/);
  const shared = await read("packages/chat-ui/src/tool-display.ts");
  const module = await transform(shared, { loader: "ts", format: "esm" });
  const helpers = await import(`data:text/javascript;base64,${Buffer.from(module.code).toString("base64")}`);
  const desktopShared = await read("apps/desktop/src/features/chat/transcript/shared.tsx");
  const keySource = desktopShared.match(/export const (?:TOOL_(?:ACTION|RUNNING)|LIFECYCLE_(?:LABEL|RUNNING))_KEYS[\s\S]*?\n\};/g)?.join("\n");
  assert.ok(keySource);
  const keyModule = await transform(keySource, { loader: "ts", format: "esm" });
  const keys = await import(`data:text/javascript;base64,${Buffer.from(keyModule.code).toString("base64")}`);
  const compiled = await transform(functionSource, { loader: "ts", format: "cjs" });
  const dependencies = {
    ...helpers,
    ...keys,
    lifecycleKindOf: m => helpers.delegationLifecycleKind(m.toolName),
    isToolRunning: m => m.status === "running",
    memoryToolDisplay: () => null,
    delegationPurposeLabel: () => "",
    toolLabel: (_t, action, status) => `${action}:${status}`,
  };
  const label = new Function(...Object.keys(dependencies), `${compiled.code}; return activityToolLabel;`)(...Object.values(dependencies));
  const t = key => key;
  for (const action of ["status", "wait", "stop"]) {
    const message = { toolName: "Bash", toolArgs: { action, taskId: "task-1" }, status: "running" };
    assert.equal(label(message, true, t), `chat.bashTaskActionRunning.${action}`);
    assert.equal(label({ ...message, status: "completed" }, true, t), `chat.bashTaskAction.${action}`);
    assert.equal(label(message, false, t), `chat.bashTaskAction.${action}`);
  }
  assert.equal(label({ toolName: "Bash", toolArgs: { command: "git status" } }, false, t), "chat.toolRan");
  assert.equal(label({ toolName: "Grep", toolArgs: { pattern: "text" } }, false, t), "chat.toolSearched");
  assert.equal(label({ toolName: "Glob" }, false, t), "chat.toolListed");
  const zh = await read("packages/i18n/src/locales/zh-CN/index.ts");
  assert.match(zh, /toolSearched: "已搜索内容"/);
  assert.match(zh, /toolSearching: "正在搜索内容"/);
});
