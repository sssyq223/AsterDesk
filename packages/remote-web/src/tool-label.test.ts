import { describe, expect, it } from "vitest";
import { mobileToolName } from "./tool-label";

describe("Chinese mobile tool names", () => {
  it.each([
    ["Glob", "查找文件"], ["Grep", "搜索内容"], ["ReadContext", "读取上下文"],
    ["Read", "读取文件"], ["Write", "写入文件"], ["PatchEdit", "编辑文件"],
    ["Bash", "运行命令"], ["functions.ReadContext", "读取上下文"],
    ["functions/TaskWait", "等待子任务"], ["functions:TaskStop", "停止子任务"],
    ["TaskList", "查看子任务"], ["Task", "委派任务"], ["ToolSearch", "查找工具"],
    ["GenerateImage", "生成图片"], ["ViewImage", "查看图片"], ["BrowserPreview", "预览页面"],
    ["plugin_pi_browser_Browser", "操作浏览器"], ["plugin_pi_session_orchestrator_SessionTask", "会话协作"],
    ["Process", "管理后台进程"],
    ["mcp_server_read_file", "server read file"], ["plugin_unknown_CustomAction", "unknown CustomAction"],
    ["MemorySearch", "搜索记忆"], ["memory_update", "管理记忆"],
    ["EnterGoalMode", "进入目标模式"], ["CompleteGoal", "完成目标"],
    ["asktool", "询问用户"], ["Skill", "加载技能"], ["new_context", "开启新上下文"],
    ["自定义工具", "自定义工具"], ["UnknownTool", "UnknownTool"], ["toString", "toString"],
    [undefined, "调用工具"], ["", "调用工具"],
  ])("%s renders as %s", (name, label) => expect(mobileToolName(name)).toBe(label));
});
