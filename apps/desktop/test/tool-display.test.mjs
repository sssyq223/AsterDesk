import assert from "node:assert/strict";
import test from "node:test";
import {
  formatToolValue,
  formatToolDuration,
  getToolAction,
  getBashTaskAction,
  getToolDisplayName,
  getToolSummary,
  getToolSummaryKey,
  getToolSummaryValue,
  isDelegationStartTool,
} from "../src/lib/tool-display.ts";

test("exec is a JavaScript script with a full, copyable source summary", () => {
  const code = 'const values = await Promise.all([tools.Grep({pattern:"TODO"})]);\ntext(values);';
  assert.equal(getToolAction("exec"), "script");
  assert.equal(getToolSummaryKey("exec", { code }), "code");
  assert.equal(getToolSummaryValue("exec", { code }), code);
  assert.ok(getToolSummary("exec", { code }).includes("Promise.all"));
  assert.equal(getToolAction("exec_command"), "run");
  assert.equal(getToolSummaryValue("exec_command", { command: "echo ok" }), "echo ok");
});

test("Bash task controls have actions without opaque argument summaries", () => {
  for (const action of ["wait", "status", "stop"]) {
    assert.equal(getBashTaskAction("Bash", { action, taskId: "opaque" }), action);
    assert.equal(getToolSummary("Bash", { action, taskId: "opaque" }), "");
  }
  assert.equal(getBashTaskAction("plugin_example_Bash", { action: "stop" }), null);
  assert.equal(getToolSummary("Bash", { command: "echo hi" }), "echo hi");
});

test("maps built-in tools to concise Codex-style actions", () => {
  assert.equal(getToolAction("Read"), "read");
  assert.equal(getToolAction("list_files"), "list");
  assert.equal(getToolAction("Grep"), "search");
  assert.equal(getToolAction("apply_patch"), "edit");
  assert.equal(getToolAction("exec_command"), "run");
  assert.equal(getToolAction("functions.exec_command"), "run");
  assert.equal(getToolAction("web_search"), "fetch");
  assert.equal(getToolAction("fork"), "fork");
  assert.equal(getToolAction("functions.fork_agent"), "fork");
});

test("image viewing has its own action and retains the path summary", () => {
  for (const name of ["ViewImage", "view_image", "functions.view_image"]) {
    assert.equal(getToolAction(name), "view-image");
    assert.equal(getToolSummary(name, { path: "C:/images/scene.png" }), "C:/images/scene.png");
    assert.equal(getToolSummaryKey(name, { path: "C:/images/scene.png" }), "path");
  }
  assert.equal(getToolAction("imagegen"), "use");
  assert.equal(getToolAction("Read"), "read");
});

test("maps fast-mode tools to their real actions", () => {
  assert.equal(getToolAction("ReadContext"), "read");
  assert.equal(getToolAction("PatchEdit"), "edit");
  assert.equal(getToolAction("Write"), "write");
  assert.equal(getToolAction("Edit"), "edit");
  assert.equal(getToolAction("Bash"), "run");
  assert.equal(getToolAction("Grep"), "search");
  assert.equal(getToolAction("Glob"), "list");
});

test("delegation is its own action, matched exactly", () => {
  assert.equal(getToolAction("Task"), "delegate");
  assert.equal(getToolAction("functions.subagent"), "delegate");
  // The lifecycle tools of ADR 0087 share the delegation presentation...
  assert.equal(getToolAction("TaskWait"), "delegate");
  assert.equal(getToolAction("TaskList"), "delegate");
  assert.equal(getToolAction("TaskStop"), "delegate");
  // ...but only the start tool is a delegation activity item.
  assert.equal(isDelegationStartTool("Task"), true);
  assert.equal(isDelegationStartTool("functions.subagent"), true);
  assert.equal(isDelegationStartTool("TaskWait"), false);
  assert.equal(isDelegationStartTool("TaskStop"), false);
  // A plugin tool that merely mentions tasks keeps its generic presentation.
  assert.equal(getToolAction("CreateTask"), "use");
  assert.equal(getToolAction("plugin_tasks_list"), "list");
});

test("a delegation row shows its label, and the agent beside it", () => {
  assert.equal(
    getToolSummary("Task", {
      agent: "code-reviewer",
      description: "Review the store",
      task: "Read app-store.ts and report dead branches.",
    }),
    "Review the store",
  );
  assert.equal(
    getToolSummaryKey("Task", { agent: "code-reviewer", task: "..." }),
    "agent",
  );
});

test("builds a single-line bounded hint from the most useful argument", () => {
  assert.equal(
    getToolSummary("Bash", { command: "pnpm test\n  --filter desktop" }),
    "pnpm test --filter desktop",
  );
  assert.equal(
    getToolSummary("Read", { filePath: "/work/src/App.tsx", query: "ignored" }),
    "/work/src/App.tsx",
  );
  assert.ok(
    getToolSummary("custom", { prompt: "x".repeat(300) }).length <= 220,
  );
});

test("reports which argument the row summary already shows", () => {
  assert.equal(getToolSummaryKey("Bash", { command: "ls", timeout: 5 }), "command");
  assert.equal(getToolSummaryKey("Read", { filePath: "/a/b.ts" }), "filePath");
  assert.equal(getToolSummaryKey("Read", { limit: 20 }), null);
  assert.equal(getToolSummaryKey("Read", "not-a-record"), null);
});

test("hands back that argument whole, for copying out of the head", () => {
  // The summary squeezes a command onto one line to fit the row; copying it
  // has to give back the command as written (D226).
  const command = "pnpm test \\\n  --filter desktop";
  assert.equal(getToolSummaryValue("Bash", { command, timeout: 5 }), command);
  assert.equal(getToolSummaryValue("Bash", { timeout: 5 }), "");
  assert.equal(getToolSummaryValue("Bash", undefined), "");
});

test("formats cyclic values without throwing and humanizes plugin names", () => {
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(formatToolValue(cyclic), "[object Object]");
  assert.equal(getToolDisplayName("plugin_issue_tracker_create"), "Issue Tracker Create");
});

test("formats processing time in the compact transcript style", () => {
  assert.equal(formatToolDuration(0), "0s");
  assert.equal(formatToolDuration(59.9), "1m");
  assert.equal(formatToolDuration(60), "1m");
  assert.equal(formatToolDuration(65), "1m 5s");
  assert.equal(formatToolDuration(3_599), "59m 59s");
  assert.equal(formatToolDuration(3_600), "1h");
  assert.equal(formatToolDuration(3_665), "1h 1m 5s");
  assert.equal(formatToolDuration(5_400), "1h 30m");
  assert.equal(formatToolDuration(86_400), "1d");
  assert.equal(formatToolDuration(90_061), "1d 1h 1m 1s");
});
