import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { zhCN } from "../../../packages/i18n/src/locales/zh-CN/index.ts";
import { getBrowserToolAction, getBrowserToolTitle, getBrowserElementLabel, getSessionTaskAction, getProcessToolAction, getBashTaskAction, getToolAction, getToolSummary } from "../src/lib/tool-display.ts";
import { isToolRunning } from "@asterdesk/chat-ui/transcript";
import { instructionReviewRequired } from "../src/lib/tool-instruction-review.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { memoryToolDisplay } = await import("../src/lib/memory-tool-display.ts");
const { lifecycleKindOf } = await import("../src/lib/subagent-topology.ts");

// Exercise the actual collapsed-group label selectors without mounting the
// transcript's store, timers or native tool services. Keep translation real.
function declarations(file, names) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  return ast.statements.filter(node =>
    (ts.isFunctionDeclaration(node) && names.includes(node.name?.text)) ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some(d => names.includes(d.name.getText(ast))))
  ).map(node => node.getText(ast)).join("\n");
}
const selectors = declarations("../src/features/chat/transcript/ActivityGroup.tsx", ["activityToolLabel", "toolBatchLabels", "activityItemDetail"]);
const keys = declarations("../src/features/chat/transcript/shared.tsx", ["TOOL_RUNNING_KEYS", "TOOL_ACTION_KEYS", "LIFECYCLE_LABEL_KEYS", "LIFECYCLE_RUNNING_KEYS"]);
const code = ts.transpileModule(keys + "\n" + selectors, {
  compilerOptions: {module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022},
}).outputText;
const context = vm.createContext({ exports:{}, getBrowserToolAction, getBrowserToolTitle, getBrowserElementLabel, getSessionTaskAction, getProcessToolAction, getBashTaskAction, getToolAction, getToolSummary, memoryToolDisplay, lifecycleKindOf, isToolRunning, instructionReviewRequired });
vm.runInContext(code, context);
const t = (key, options = {}) => {
  const value = key.split(".").reduce((value, part) => value?.[part], zhCN) ?? key;
  return value.replace(/\{\{(\w+)\}\}/g, (match, name) => options[name] ?? match);
};
const message = (action, status = "running", extra = {}) => ({
  id:action,role:"tool",toolName:"plugin_pi_browser_Browser",toolArgs:{action},toolStatus:status, ...extra,
});

test("a folded screenshot operation reads as an action, with no JSON suffix", () => {
  const row = message("screenshot");
  assert.equal(context.activityToolLabel(row, true, t), "正在截取页面");
  assert.equal(getToolSummary(row.toolName, row.toolArgs), "");
  assert.equal(context.activityToolLabel({...row,toolStatus:"success"}, false, t), "已截取页面");
});

test("all browser actions use localized running and completed labels for object and string args", () => {
  for (const action of ["navigate","snapshot","screenshot","click","fill","evaluate","console","cdp"]) {
    for (const name of ["Browser","plugin_pi_browser_Browser","plugin.pi.browser.Browser"]) {
      for (const args of [{action}, JSON.stringify({action})]) {
        const row = message(action,"running",{toolName:name,toolArgs:args});
        assert.equal(context.activityToolLabel(row,true,t), zhCN.chat.browserActionRunning[action]);
        assert.equal(context.activityToolLabel(row,false,t), zhCN.chat.browserAction[action]);
        assert.doesNotMatch(getToolSummary(name,args), /[{}]|"action"/);
      }
    }
  }
});

test("completed mixed batches retain distinct browser actions in first-seen order", () => {
  const rows = [message("screenshot","success"), message("click","success"), message("screenshot","success"),
    {id:"run",role:"tool",toolName:"Bash",toolArgs:{command:"echo ok"},toolStatus:"success"},
    {id:"memory",role:"tool",toolName:"memory_list",toolArgs:{view:"directory"},toolStatus:"success"}];
  const labels = Array.from(context.toolBatchLabels(rows.map(message=>({kind:"tool",message})),false,t));
  assert.deepEqual(labels, ["已截取页面","已点击页面元素","已运行命令","已浏览记忆"]);
});

test("browser targets stay useful while scripts stay in expanded details", () => {
  assert.equal(getToolSummary("Browser", {action:"navigate",url:"https://example.test"}),"https://example.test");
  assert.equal(getToolSummary("Browser", JSON.stringify({action:"click",uid:"e12"})),"");
  assert.equal(getToolSummary("Browser", {action:"evaluate",expression:"document.title"}),"当前页面");
  assert.equal(getToolSummary("Bash", {command:"echo ok"}),"echo ok");
  assert.match(getToolSummary("Fetch", {action:"screenshot"}), /screenshot/);
});

test("folded browser details omit IDs while pending and prefer the reported button name", () => {
  const row = message("click", "running", {toolArgs:{action:"click",uid:"e11_25"}});
  assert.equal(context.activityItemDetail({kind:"tool",message:row}), "");
  const completed = {...row,toolStatus:"success",toolResult:{details:{pointer:{label:'button "生成通知单"'}}}};
  assert.equal(context.activityItemDetail({kind:"tool",message:completed}), "“生成通知单”按钮");
});


test("browser purpose titles replace live narration without claiming completion", () => {
  const row = message("evaluate", "running", {toolArgs:{action:"evaluate",title:"检查合同筛选",expression:"document.title"}});
  for (const status of ["running", "success", "error", "denied"]) {
    const current = {...row,toolStatus:status};
    assert.equal(context.activityToolLabel(current,status === "running",t), "检查合同筛选");
    assert.equal(context.activityItemDetail({kind:"tool",message:current}), "");
  }
  // A completed group remains compact rather than joining every step title.
  assert.deepEqual(Array.from(context.toolBatchLabels([{kind:"tool",message:row}],false,t)), ["已执行页面脚本"]);
});

test("browser purpose titles support replay envelopes and safe fallback", () => {
  for (const args of [{action:"click",title:"  打开\n账号菜单  "}, JSON.stringify({action:"click",title:"打开账号菜单"})]) {
    assert.equal(getBrowserToolTitle("plugin_pi_browser_Browser", args), (typeof args === "string" ? "打开账号菜单" : "打开 账号菜单"));
  }
  for (const title of [undefined, null, 42, {}, " \n "]) {
    const row = message("screenshot","running",{toolArgs:{action:"screenshot",title}});
    assert.equal(getBrowserToolTitle(row.toolName,row.toolArgs), "");
    assert.equal(context.activityToolLabel(row,true,t), "正在截取页面");
  }
  assert.equal(getBrowserToolTitle("Fetch",{action:"evaluate",title:"Not a browser"}), "");
  assert.ok(getBrowserToolTitle("Browser",{action:"evaluate",title:"x".repeat(500)}).length <= 120);
});

test("bundled Browser accepts a purpose without changing the executed operation", async () => {
  const pluginSource = readFileSync(new URL("../resources/plugins/pi.browser/main.js", import.meta.url), "utf8");
  let tool;
  const calls = [];
  const sandbox = vm.createContext({pi:{
    agent:{registerTool:async value => {tool = value;}},
    browser:{evaluate:async args => {calls.push(args);return {value:23};}, getState:async () => ({title:"Contract workbench",url:"https://example.test"})},
  }});
  vm.runInContext(pluginSource.replaceAll("export async function", "async function"),sandbox);
  await vm.runInContext("onLoad()",sandbox);
  assert.equal(tool.schema.properties.title.type,"string");
  assert.equal(tool.schema.required.includes("title"),false); // Old clients remain valid.
  const result = await tool.execute({action:"evaluate",title:"检查合同筛选",expression:"document.title"});
  assert.equal(JSON.stringify(calls),JSON.stringify([{expression:"document.title"}]));
  assert.equal(result.page.title,"Contract workbench");
  assert.equal(result.result.value,23);
});


test("managed process calls use lifecycle labels rather than raw JSON or IDs", () => {
  for (const action of ["start","status","logs","stop","list"]) {
    const row={id:action,role:"tool",toolName:"Process",toolArgs:{action,processId:"opaque"},toolStatus:"running"};
    assert.equal(context.activityToolLabel(row,true,t),zhCN.chat.processActionRunning[action]);
    assert.equal(context.activityToolLabel(row,false,t),zhCN.chat.processAction[action]);
    assert.equal(getToolSummary(row.toolName,row.toolArgs),"");
  }
  assert.equal(getToolSummary("Process",{action:"start",command:"npm run dev"}),"npm run dev");
});
