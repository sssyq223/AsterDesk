# 会话专家的声明、持久化与执行

> **翻译说明**　本页与[英文源规格](/spec/07-plugins/19-session-experts)一一对应。代码、协议字段和标识符保持原文。如有歧义，以英文版为准。

每个插件最多提供 16 个专家，每个专家最多包含 16 个版本。请使用 `schemaVersion: 1` 和 SDK 的 `PluginExpertContrib` 类型。以下是一个声明示例。

```json
{
  "schemaVersion": 1, "id": "demo.review", "name": "Review", "version": "1.0.0",
  "main": "index.js", "permissions": ["agent.expert"],
  "contributes": { "experts": [{
    "id": "review", "label": "Review", "latest": "v2",
    "versions": { "v1": { "prompt": "Review changes." }, "v2": { "entry": "review.mjs" } }
  }] }
}
```

插件包必须包含所有引用的文件。SDK 校验标识符、版本引用、角色授权和资源上限。DevKit 与宿主校验包内路径和资源，保留的旧版本也在校验范围内。私有 HTTP MCP 端点必须匹配 `net.domains`，或声明 `net.anyHost`。后者不对元数据主机提供一揽子豁免。`agent.expert` 和 `net.anyHost` 均须分别获得明确批准，开发加载和升级时也一样。两者本身都不授予执行权限或额外网络访问权。专家声明不能作为渲染进程扩展。

## 宿主内部契约

- `experts.createSession` 接受普通本地会话选项，以及严格限定的 `binding: { pluginId, expertId, boundVersion }`。当前插件必须已启用、在作用域内且授权仍然有效。经过校验的声明必须将所选版本标为 `latest`。选择已过期或专家不可用时，创建操作回滚。响应与 `session.create` 相同，均为 `{ session }`。不提供为已有会话历史追加或切换专家的操作。
- `experts.resolve({ sessionId })` 再次检查可用性、授权、插件包和当前项目。`unbound` 表示没有绑定。`exact` 返回绑定和 `latestVersion`，即使已有更新版本也一样。`upgraded` 表示固定版本已不存在，只报告建议使用的最新版本，**不写入任何变更**。`unavailable` 保留绑定并报告原因。撤销权限、禁用、移除或重新安装插件后，会话历史和模式都保留。
- 桌面端可以读取解析结果的元数据。插件和渲染进程都无法访问不受限的创建 RPC 或本轮提示词。
- 仅宿主可访问的状态接口会核验完整绑定和会话可见性。每个会话最多包含 512 个 JSON 键和 256 个逻辑文件，值与文件内容合计最多 10 MiB。不提供物理路径或通用存储 RPC。详见[数据存储](../03-runtime/04-data-storage.md)。

未绑定专家的个人助手会话在解析时不包含专家指令。注册为助手不会授予执行专家的权限。宿主拒绝已绑定专家的助手，也拒绝来自原生或远程运行时的专家执行请求。

## 本地桌面端的选择与执行

在「新建聊天」旁选择专家，即可创建绑定特定版本的本地会话。普通创建流程、已有历史、模式和权限控件保持不变。没有候选项时隐藏选择器。输入框显示绑定和版本。若版本缺失或插件不可用，系统会阻止发送并保留历史。恢复插件、授权、项目作用域或保留版本后即可重试。

- `sessionExpertsList` 将所选路径映射到已注册的项目 ID。路径未知时返回空列表，不回退到全局范围。`experts.list` 仅返回已获批准、处于活动状态且受支持的最新版本。候选项包含 `binding`、`label` 和可选的 `description`，不含提示词正文。
- `sessionExpertCreate` 只转发普通创建元数据和绑定。`experts.createPromptSession` 在创建绑定会话之前再次核对最新版本和项目。`sessionExpertResolve` 通过 `experts.resolve` 读取已保存的身份。解析本身不授予执行权限。
- 专家可使用非空 `prompt`、经校验的包内 `promptFile`、JavaScript `entry`、包内 `skills: string[]` 或 `privateMcpServers`（沿用 SDK 的 MCP 服务器声明）。JavaScript `privateTools` 和提交前检查 `checks` 需要入口文件。版本内的 `subagents` 与 `roles` 无需入口文件。基础模式不受支持时，仍会阻止激活。
- `experts.forTurn` 核验实际会话、激活状态、授权、插件包和固定版本。只有专家明确为 `null` 时才按普通会话处理。保留的旧版本仍可执行。遇到版本移除、授权撤销或读取失败时，禁止悄悄切换到普通会话或更新版本。专家指令仅对主智能体生效，不写入子智能体系统提示词、历史或持久化的上下文覆盖层。

## 可执行专家

在 Agent 模式下，受管理的本地主智能体可以加载所有获准的专家资源。Plan 和 Goal 模式可启动仅执行检查的租约，不提供私有工具、Skill、MCP 服务器、子智能体或角色。仅含提示词的专家无需额外进程。

经批准的 Goal 执行会切换到 Agent 模式，在获得常规 Agent 私有资源的同时保留 `delivery` 和 `goalStage` 检查。普通 Agent 轮次只允许 `delivery`，Plan 允许 `planDraft`，Goal 协商阶段允许 `planDraft` 和 `goalStage`。批准权仍归用户。

获准的插件作为受信任的 Node 代码运行。独立进程提供故障隔离，但不限制操作系统访问。它无法使用常驻的 `pi` 桥接接口。入口可导出具名函数和 `tools` 对象，也可默认导出包含相同成员的对象。所有已声明的工具都必须存在。例如，在该版本的 `privateTools` 中声明 `count` 后，可按以下方式实现。

```js
let counts;
export async function onActivate(ctx) {
  counts = await ctx.state.auto("counts", { n: 0 });
}
export const tools = {
  async count(args, ctx) {
    counts.n++;
    await ctx.state.flush();
    return String(counts.n);
  },
};
```

`ctx` 提供 `sessionId`、`binding` 和私有 JSON 状态 `state`。显式访问时，应等待 `get`、`set` 和 `delete` 完成。写入操作会等待宿主确认。`auto` 观察嵌套修改，专家进程每 200 毫秒合并一次已修改的键。每批最多 64 项变更，由 Rust 在单个事务中提交，宿主端没有第二层延迟缓存。`flush()` 等待待处理的写入完成。关键变更应显式刷新。崩溃、取消或超时可能使尚未确认的写入丢失，定时器间隔不能保证数据已经持久化。

每个进程只服务一个活动会话，即使两个会话固定到相同版本也各用独立进程。轮次成功结束时，先刷新状态，再启动五分钟空闲计时器。正常退出时调用可选的 `onDeactivate(ctx)` 并刷新。强制终止时可能不会调用该函数。重启后应在 `onActivate` 中从状态恢复，不能依赖模块全局变量或已打开的句柄。禁用或移除插件、改变其作用域或失去授权都会使执行资格失效。

安装授权与工具授权分开。每次私有工具调用都必须遵守宿主权限策略，至少按中风险处理，并沿用常规会话的权限决策。分发前还须重新检查绑定。归一化后的工具结果文本最大为 1 MiB。激活、执行、刷新和停用的时限分别为 10、60、5 和 3 秒。实例失败后，不会静默改用常驻插件或未绑定的聊天。

### 逻辑 UTF-8 状态文件

`ctx.state` 新增 `readFile(name): Promise<string | undefined>`、`writeFile(name, content: string): Promise<void>` 和 `deleteFile(name): Promise<void>`。这些逻辑 UTF-8 文件由 Rust 持有，保存在既有 SQLite `session_expert_files` 表中，不是操作系统或工作区文件，无需数据库迁移。每次 RPC 均核验精确的 `sessionId`、`pluginId`、`expertId`、`boundVersion`、会话作用域及当前授权，调用者不能覆盖进程所属的会话或绑定。

名称必须是有效的普通逻辑名称，最多 128 字节，不能作为路径。沿用最多 256 个文件以及 KV 值和文件内容合计 10 MiB 的上限。缺失文件的 `readFile` 返回 `undefined`，而缺失 KV 键的 `get` 仍返回 `null`。空字符串会保留；删除不存在的文件不产生变更。文件与 KV 命名空间独立，同名文件和键可以共存。

文件操作与 KV 状态使用同一操作队列。`writeFile` 和 `deleteFile` 只有收到明确的 Host 确认后才完成，`flush()` 也会等待已排队的文件写入和删除。错误仍会向上传递。崩溃或强制终止后只保证已确认的数据可恢复；空闲回收或重启后，应在 `onActivate` 中与 KV 状态一同恢复。

### 私有 JavaScript 工具结果

`ExpertPrivateToolHandler` 可返回 `unknown` 或 `Promise<unknown>`。字符串保持原样。若返回值是包含 `content` 数组的非数组对象，则提取 `type` 为 `"text"` 的块，以 `String(text ?? '')` 转换，过滤空字符串；若仍有文本，以 `\n` 拼接。否则使用 `JSON.stringify(value ?? null, null, 2)`。顶层 `null` 和 `undefined` 因而变为 `"null"`；没有非空文本的内容数组会回退为 JSON，而不是空结果。

顶层函数或 symbol，以及 JSON 序列化错误（例如循环引用、BigInt）会拒绝调用，不会伪装为成功文本。处理函数错误与取消语义不变。结果在专家进程内归一化，跨运行时边界仍使用既有 `{ text }` 响应；归一化文本继续受 1 MiB UTF-8 输出预算限制，不新增结构化结果协议，也不绕过预算。

## 本地主智能体的提交前检查

在专家版本上声明 `"entry": "review.mjs", "checks": [{ "id": "quality", "appliesTo": ["delivery"] }]`。在入口的 `checks` 映射中导出对应的 `beforeTurnFinish` 处理函数。`appliesTo` 为非空列表，可选值为 `delivery`、`planDraft` 和 `goalStage`，不得重复。委派智能体和普通会话不参加检查。检查不能替代工具审批，也无法回滚工具已经产生的副作用。

- `delivery` 检查 Agent 主智能体的最终助手回复文本。
- `planDraft` 在 `plans.submit` 前检查 `SubmitPlan` 或 `SubmitGoal` 提交的原始标题、Markdown 正文和审批问题。通过检查后仍须计算产物哈希、校验提案、取得用户批准并遵守任务槽独占规则。
- `goalStage` 在完成状态持久化前，检查 Goal 主智能体的 `CompleteGoal` 摘要及各项标准的证据。宿主仍会审核已批准的目标、必需证据、当前执行情况和完成状态转换。
- 上下文包括检查场景 `surface` 与候选内容 `candidate`。`assistantText` 和 `candidateDigest` 始终存在。计划草稿另含 `planTitle`、`planMarkdown`、`planQuestion`。目标完成另含 `stageSummary` 和 `stageArtifacts`（从标准 ID 到证据的映射）。这些字段是待提交的输入，不能据此推断宿主已接受变更。
- 摘要值绑定检查场景和候选内容的精确字段。目标标准采用规范顺序。Agent 交付摘要保持向后兼容。确认回复和成功的检查结果都不能跨场景或跨候选内容复用。

```js
export const checks = {
  quality({ candidate, confirmationReply }) {
    if (!candidate.assistantText.includes("Sources:")) {
      return { action: "revise", message: "Include a Sources: section." };
    }
    if (!confirmationReply) return {
      action: "requestConfirmation",
      confirmation: {
        title: "Deliver the report?", summary: "The source list is present.",
        actions: [{ id: "send", label: "Deliver" }, { id: "stop", label: "Stop" }],
      },
    };
    return confirmationReply.actionId === "send"
      ? { action: "accept" } : { action: "blocked", reason: "Delivery declined." };
  },
};
```

- 检查按声明顺序运行。成功结果仅在本轮缓存，键由检查 ID 和区分场景的候选摘要组成。输入变化后重新检查。最近 32 次尝试保留长度受限的原因和证据摘要。
- `revise` 在同一轮内向模型私下提供草稿和反馈。轮次中途保存检查点时只保留提醒。助手文本在检查结论确定前暂存。被拒绝的草稿和私有反馈不会成为对话记录事件。`blocked` 以错误结束交付。
- 钩子出错、处理函数缺失或决策无效时，默认阻止提交。`required: false` 允许检查执行失败，但不能忽略明确的阻止决定。`timeoutMs` 必须是正整数，默认 30000 毫秒，限定在 1000–120000 毫秒。
- 即使处于 Auto 模式，`requestConfirmation` 也会暂停并等待用户。请求需提供标题、摘要和 1–8 个 ID 唯一的操作，可选填仅供展示的相对路径 `previewFilePath`。仅当 `allowNote: true` 时允许附注，最多 4096 个 UTF-8 字节。用户答复后，对相同候选内容重新执行同一检查，不会自动放行。等待用户的时间单独计算，不计入钩子超时。连续请求 8 次仍无最终决策时，系统阻止提交。每修订 256 次，宿主询问用户继续还是停止。`revision_loop_guard` 为保留标识符。
- 等待期间，输入框仍支持停止和排队，但禁止中途引导。重新加载后可恢复仍有效的确认卡片。用户停止、轮次结束、失去授权或宿主重启后，中断的卡片只能关闭。答复不会被重放为将来的同意。停止还会从对话历史中移除等待检查结论的草稿，同时保留其后的系统状态更新。

## 私有 Skill 与 MCP 租约

仅含 Skill 或仅含 MCP 的专家不需要指令或 JavaScript 入口。主进程（Main）为每个正在执行的本地 Agent 轮次签发新的不透明调用凭证。主智能体和获明确授权的本地角色只接收各自的 Skill 摘要与已发现的私有工具 schema。包路径、服务器配置、设置、环境和请求头留在 Main 或受限的 MCP 子进程中。

私有资源不会进入共享插件目录、持久化资源覆盖层、普通委派智能体、助手、原生或远程运行时，也不会进入上下文压缩请求。Plan 和 Goal 保留指令和仅执行检查的租约，不获得这些私有资源。

Skill ID 使用本次调用内有效的 `expert:<index>`。读取 Skill 时，所属运行时内部附加角色凭证。Rust 在访问时检查当前会话、项目、激活状态、授权、精确绑定与版本、Agent 模式及活动轮次。只允许读取包内 UTF-8 内容，最大 256 KiB。若权限已变更或撤销，迟到的响应会被拒绝，不再发布。

MCP 沿用既有服务器校验、设置引用、显式出站策略和受限客户端，不使用常驻或全局注册表。可信默认值和已保存设置由 Main 解析。每次调用都按中风险请求宿主审批，并在分发前以及完成后重新核验权限。每份租约的发现结果固定不变，最多 128 个工具，每项最多 64 KiB。断开连接后租约失效，禁止沿用旧审批重新连接到已变更的工具目录。错误与审计记录省略服务器提供的诊断信息，以免泄露机密。

停止、清空、释放会话、撤销或移除插件、替换运行时和关机都会关闭所属客户端。轮次完成时也会关闭所有 MCP 客户端。迟到的发现结果或调用结果不能重新激活已经关闭的租约。混用 JavaScript 与 MCP 的专家仍会刷新并复用 JS 进程，沿用五分钟空闲计时。下一轮通过新客户端和新凭证重新发现 MCP 工具。

## 专家角色与本地 Task 委派

`roles` 可向 `main` 或已声明的本地子智能体授予版本私有的 `tools`（声明的 JS 名称）、`mcp`（服务器 ID）和 `skills`（包内相对路径）。省略 `roles` 或将其留空时，主角色保留已声明的全部访问权。只要存在任何角色条目，主角色就仅获得 `roles.main` 中的权限，省略这一项则没有私有访问权。本地角色获得 `roles[name]` 与其内联授权的并集，不会隐式继承主角色权限。宿主内置工具仍遵循常规宿主策略。

```json
{
  "skills": ["audit.md"],
  "roles": { "main": {}, "auditor": { "skills": ["audit.md"] } },
  "subagents": {
    "inheritGlobal": false,
    "local": [{ "name": "auditor", "description": "Audit a change",
      "prompt": "Check the change using your private manual.",
      "builtinTools": ["Read", "Glob", "Grep"] }]
  }
}
```

`subagents.inheritGlobal` 默认为 true。设为 false 后，Task 既不能发现普通智能体，也不能调用它们。本地角色名称经过规范化后，不得与可见的普通智能体或其他角色重名。`builtinTools` 默认为 Read、Glob 和 Grep，空列表表示不授予任何内置工具。只接受可分配的内置工具。不得通过通配符、插件或 MCP 继承、递归委派或用户交互工具扩大访问权。显式指定的模型和思考偏好沿用既有委派模型授权及回退规则。

Main 在每一轮为主角色和各本地角色分别创建不透明凭证。它根据凭证确定角色，检查成员资格，再将可信角色传给 Rust 的 `experts.approveTool` 或 `experts.readSkill`。模型传入的角色或凭证参数不能作为授权依据。Rust 独立核验活动轮次、绑定、角色授权和审批。尚未执行的审批在执行前须重新验证。MCP 发现过程会跳过未授权给任何角色的服务器。路径、设置与传输配置留在 Main，私有目录中的工具不会成为共享工具。

本地角色使用 Task、TaskWait 和 TaskStop，权限归属于父调用。父调用停止、结束或被替换时会取消这些任务并拒绝迟到的结果。这些委派智能体不能恢复私有上下文，也不能将其保存到检查点。后续轮次必须重新创建 Task 并重新授权。普通后台任务仍沿用已有的跨轮次行为。公开报告与状态保持可见，调用凭证不持久化。

角色消息和工具事件不会转发到父级事件流，也不会追加到运行时历史、检查点、持久化发件箱或持久对话记录中。父级不会继承子级专用指令、私有 Skill 正文和工具目录，只会收到其请求的最终报告。Plan 和 Goal 保留主智能体指令与提交前检查，不执行私有角色。
