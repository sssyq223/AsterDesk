/** Presentation only: never rewrite the protocol tool name or its payload. */
const toolLabels: Record<string, string> = {
  glob: "查找文件", list: "列出文件", listfiles: "列出文件", findfiles: "查找文件",
  grep: "搜索内容", rg: "搜索内容", search: "搜索内容", searchfiles: "搜索内容",
  read: "读取文件", readfile: "读取文件", fileread: "读取文件", readcontext: "读取文件",
  write: "写入文件", writefile: "写入文件", createfile: "创建文件",
  edit: "编辑文件", editfile: "编辑文件", patchedit: "编辑文件", applypatch: "应用修改", patch: "应用修改",
  process: "管理后台进程",
  exec: "执行脚本",
  bash: "运行命令", shell: "运行命令", execcommand: "运行命令", runcommand: "运行命令", command: "运行命令", run: "运行命令", terminal: "操作终端",
  websearch: "搜索网页", searchquery: "搜索网页", webfetch: "获取网页", fetch: "获取内容", http: "请求网络内容",
  browser: "操作浏览器", browserpreview: "预览页面", viewimage: "查看图片", generateimage: "生成图片",
  toolsearch: "查找工具", skill: "加载技能", asktool: "询问用户", askuserquestion: "询问用户",
  task: "委派任务", taskwait: "等待子任务", tasklist: "查看子任务", taskstop: "停止子任务", sessiontask: "会话协作",
  fork: "创建会话分支", forksession: "创建会话分支", forkagent: "创建智能体分支", forktask: "创建任务分支",
  enterplanmode: "进入计划模式", exitplanmode: "提交计划", entergoalmode: "进入目标模式", completegoal: "完成目标", newcontext: "开启新上下文",
  plugincheck: "校验插件", pluginscaffold: "创建插件", pluginpack: "打包插件",
  memorysearch: "搜索记忆", memoryread: "读取记忆", memorywrite: "保存记忆", memorylist: "查看记忆", memorydelete: "删除记忆",
};

export function mobileToolName(name?: string): string {
  const raw = name?.trim();
  if (!raw) return "调用工具";
  // Standard provider namespaces and plugin prefixes are not user-facing names.
  const bare = raw.split(/[.:/]/).pop() || raw;
  const normalized = bare.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (Object.hasOwn(toolLabels, normalized)) return toolLabels[normalized];
  if (/^(plugin|mcp)[_-]/i.test(bare)) {
    const suffix = bare.split(/[_-]/).pop()?.toLowerCase() || "";
    if (Object.hasOwn(toolLabels, suffix)) return toolLabels[suffix];
    return bare.replace(/^(plugin|mcp)[_-]/i, "").replace(/[_-]+/g, " ");
  }
  if (/memory/i.test(raw)) return "管理记忆";
  if (/[\u3400-\u9fff]/.test(raw)) return raw;
  return bare;
}
