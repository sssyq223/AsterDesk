import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { catalogs } from "../../../packages/i18n/src/index.ts";
import { getBashTaskAction, getBrowserToolAction, getBrowserToolTitle, getProcessToolAction, getSessionTaskAction, getToolAction, getToolSummary } from "../src/lib/tool-display.ts";
import { isToolRunning } from "@asterdesk/chat-ui/transcript";
import { instructionReviewRequired } from "../src/lib/tool-instruction-review.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { memoryToolDisplay } = await import("../src/lib/memory-tool-display.ts");
const { lifecycleKindOf } = await import("../src/lib/subagent-topology.ts");
const toolName = "plugin_pi_session_orchestrator_SessionTask";
const actions = ["models", "spawn", "send", "status", "list", "result", "wait", "supervise", "accept", "cancel"];
const translate = (locale) => (key) => key.split(".").reduce((value, part) => value?.[part], catalogs[locale]) ?? key;

// Run the production group selectors and standalone-row label expressions.
// No transcript store, host calls or user sessions are needed for presentation.
function declarations(file, names) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found = [];
  const visit = node => {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) found.push(node.getText(ast));
    else if (ts.isVariableDeclaration(node) && names.includes(node.name.getText(ast))) found.push(`const ${node.getText(ast)};`);
    else ts.forEachChild(node, visit);
  };
  visit(ast);
  assert.equal(found.length, names.length);
  return found.join("\n");
}
const groupCode = declarations("../src/features/chat/transcript/ActivityGroup.tsx", ["activityToolLabel", "toolBatchLabels", "activityItemDetail"]);
const rowCode = declarations("../src/features/chat/transcript/ToolRow.tsx", ["reviewRequired", "sessionAction", "browserTitle", "processAction", "bashTaskAction", "bashTaskLabel", "processLabel", "actionLabel"]);
function run(code, values = {}) {
  const context = vm.createContext({ exports:{}, run:undefined, getBashTaskAction, getBrowserToolAction, getBrowserToolTitle, getProcessToolAction, getSessionTaskAction, getToolAction, getToolSummary, memoryToolDisplay, lifecycleKindOf, isToolRunning, instructionReviewRequired, ...values });
  vm.runInContext(ts.transpileModule(code, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText, context);
  return context;
}
const { transcriptToolSummary } = await import("../src/lib/tool-presentation.ts");
const group = run(groupCode, { transcriptToolSummary });
const row = (args, status = "running") => ({id:"task",role:"tool",toolName,toolArgs:args,toolStatus:status});

test("reported model and spawn rows read as prose instead of structured arguments", () => {
  const models = row({action:"models"});
  const spawn = row({action:"spawn",model:"e1d577bc-a828-4205-b9cc-941cfb42f1cc/cn:deepseek-v4.1-flash",task:"Long internal brief",title:"CN 赫顿玛尔坐标审计"});
  const t = translate("zh-CN");
  assert.equal(group.activityToolLabel(models,true,t), "正在查看可用模型");
  assert.equal(group.activityItemDetail({kind:"tool",message:models}), "");
  assert.equal(group.activityToolLabel(spawn,true,t), "正在启动子智能体任务");
  assert.equal(group.activityItemDetail({kind:"tool",message:spawn}), "CN 赫顿玛尔坐标审计");
  assert.deepEqual(Array.from(group.toolBatchLabels([models,spawn,models].map(message=>({kind:"tool",message})),false,t)), ["已查看可用模型","已启动子智能体任务"]);
});

test("all supported actions agree in standalone and folded rows in every shipped locale", () => {
  for (const locale of Object.keys(catalogs)) for (const action of actions) for (const running of [true,false]) {
    for (const args of [{action},JSON.stringify({action})]) {
      const message = row(args, running ? "running" : "success");
      const t = translate(locale);
      const expected = catalogs[locale].chat[running ? "sessionTaskActionRunning" : "sessionTaskAction"][action];
      assert.ok(expected && !expected.includes("chat."));
      assert.equal(group.activityToolLabel(message,running,t),expected);
      const result = run(rowCode + "\nexports.label = actionLabel;", {message,status:message.toolStatus,memoryDisplay:null,t});
      assert.equal(result.exports.label,expected);
      assert.equal(getToolSummary(toolName,args), "");
    }
  }
});

test("session IDs and model keys stay out of collapsed summaries without changing arguments", () => {
  for (const action of actions) {
    const args = Object.freeze({action,sessionId:"opaque-session",sessionIds:["opaque-session"],model:"provider-id/model",messageId:"opaque-message"});
    assert.equal(getToolSummary(toolName,args), "");
    assert.equal(args.sessionId,"opaque-session");
  }
  assert.equal(getToolSummary(toolName,{action:"spawn",task:"A\nshort task"}),"A short task");
  assert.equal(getToolSummary(toolName,{action:"send",message:"Follow up"}),"Follow up");
  assert.equal(getToolSummary(toolName,{action:"accept",note:"Reviewed"}),"Reviewed");
  assert.equal(getToolSummary(toolName,{action:"spawn",title:"x".repeat(500)}).length,120);
});

test("only the known SessionTask tool and actions use orchestration labels", () => {
  for (const name of [toolName,"SessionTask","plugin.pi.session_orchestrator.SessionTask"]) {
    assert.equal(getSessionTaskAction(name,{action:"models"}),"models");
  }
  for (const name of ["CreateSessionTask","Task","plugin_other_SessionTask","Browser"]) {
    assert.equal(getSessionTaskAction(name,{action:"spawn"}),null);
  }
  for (const args of [null,"{",[],{action:"future"},{action:4}]) assert.equal(getSessionTaskAction(toolName,args),null);
  assert.equal(getToolAction(toolName),"use"); // Presentation must not create native Task topology.
  assert.equal(getToolSummary("Bash",{command:"echo ok"}),"echo ok");
});
