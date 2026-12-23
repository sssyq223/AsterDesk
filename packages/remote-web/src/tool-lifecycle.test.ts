import { describe, expect, it } from "vitest";
import { mobileToolActivityPresentation, mobileToolPresentation } from "../browser/tool-presentation.js";
import { isToolRunning } from "../../chat-ui/src/tool-lifecycle.js";

const bash = { toolName: "Bash", toolArgs: { command: "cargo check" } };
describe("tool lifecycle presentation", () => {
  it.each(["success", "error", "denied", "aborted"])("does not revive a %s tool from a stale streaming flag", toolStatus => {
    const message = { ...bash, toolStatus, status: "streaming" };
    expect(isToolRunning(message)).toBe(false);
    expect(mobileToolPresentation(message)).toMatchObject({ running: false, label: "已运行命令" });
  });
  it("honors a recorded completion before a stale running status", () => {
    expect(mobileToolPresentation({ ...bash, toolStatus: "running", status: "streaming", toolCompletedAt: new Date(2000).toISOString() })).toMatchObject({ running: false, label: "已运行命令" });
  });
  it("keeps genuinely running tools live and supports legacy streaming rows", () => {
    for (const message of [{ toolStatus: "running" }, { status: "streaming" }]) {
      expect(mobileToolPresentation({ ...bash, ...message })).toMatchObject({ running: true, label: "正在运行命令" });
    }
    expect(mobileToolPresentation({ ...bash, status: "complete" }).running).toBe(false);
  });
  it("shows only the newest pending tool and falls back when it finishes first", () => {
    const older = {toolName:"Bash",toolArgs:{command:"cargo check"},toolStatus:"running"};
    const newest = {toolName:"Read",toolArgs:{path:"latest.ts"},toolStatus:"running"};
    const header = mobileToolActivityPresentation([older,newest]);
    expect(header).toMatchObject({running:true,headerTool:newest});
    expect(header.label).toContain("latest.ts");
    expect(header.label).not.toContain("cargo check");
    expect(mobileToolActivityPresentation([older,{...newest,toolStatus:"success"}])).toMatchObject({running:true,headerTool:older});
    expect(mobileToolActivityPresentation([{...older,toolStatus:"success"},{...newest,toolStatus:"success"}])).toMatchObject({running:false,label:"已运行命令、已读取文件"});
  });
  it("keeps the latest completed tool icon after a settled mixed batch", () => {
    const edit = {toolName:"functions.PatchEdit",toolStatus:"success"};
    const bashDone = {toolName:"functions.Bash",toolStatus:"success"};
    const read = {toolName:"functions.Read",toolStatus:"success"};
    expect(mobileToolActivityPresentation([edit,bashDone,read],true)).toMatchObject({running:false,headerTool:read,label:"已编辑文件、已运行命令、已读取文件"});
    expect(mobileToolActivityPresentation([edit,bashDone,read],false)).toMatchObject({running:false,headerTool:read,label:"已编辑文件、已运行命令、已读取文件"});
  });
  it("summarizes multiple calls even when their operation is the same while keeping the latest icon", () => {
    const first = {toolName:"Read",toolArgs:{path:"first.ts"},toolStatus:"success"};
    const latest = {toolName:"Read",toolArgs:{path:"latest.ts"},toolStatus:"success"};
    expect(mobileToolActivityPresentation([first,latest],true).headerTool).toBe(latest);
    expect(mobileToolActivityPresentation([first,latest]).headerTool).toBe(latest);
    expect(mobileToolActivityPresentation([first,latest]).label).toBe("已读取文件");
  });
  it.each(["success","error","denied","aborted"])("preserves a single %s tool icon", toolStatus => {
    const only = {...bash,toolStatus,status:"streaming"};
    expect(mobileToolActivityPresentation([only])).toMatchObject({running:false,headerTool:only});
  });
  it("keeps a genuinely running tool icon even when the outer batch flag has settled", () => {
    const pending = {...bash,toolStatus:"running"};
    const done = {toolName:"Read",toolStatus:"success"};
    expect(mobileToolActivityPresentation([pending,done],false)).toMatchObject({running:true,headerTool:pending});
    expect(mobileToolActivityPresentation([])).toMatchObject({running:false,headerTool:undefined,label:""});
  });
  it("summarizes browser actions while keeping their individual purpose titles", () => {
    const browser = (action:string,title:string) => ({toolName:"plugin_pi_browser_Browser",toolArgs:{action,title},toolStatus:"success"});
    const tools=[browser("snapshot","查看已打开的谷歌付款中心"),browser("navigate","打开谷歌付款资料设置入口"),browser("evaluate","确认付款设置入口的加载结果"),browser("snapshot","读取付款中心正文和可见设置入口")];
    expect(mobileToolActivityPresentation(tools)).toMatchObject({running:false,headerTool:tools[3],label:"已读取页面结构、已打开页面、已执行页面脚本"});
    expect(mobileToolPresentation(tools[0]).label).toBe("查看已打开的谷歌付款中心");
    expect(mobileToolPresentation(tools[0],false).label).toBe("已读取页面结构");
    expect(mobileToolActivityPresentation([tools[0],{...tools[1],toolStatus:"running"}])).toMatchObject({running:true,label:"打开谷歌付款资料设置入口"});
  });
});
