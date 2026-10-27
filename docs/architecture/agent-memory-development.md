# AsterDesk Agent 主动记忆开发文档

## 当前实现约定（2026-10-23，覆盖下方历史草案）

- 开发工作树：`feature/agent-memory`，默认关闭；全局开关与所选试用会话同时满足才启用。未选择的会话保持原行为。
- **主模型在工作中主动调用记忆工具**。不启动每轮异步总结模型，不扫描旧聊天，不在压缩时提取记忆。
- Runtime 每轮刷新授权；启用时追加记忆指导并提供工具，失败关闭。Host 每次调用重新核对授权、持久化 Agent 模式与主会话身份。关闭后拒绝后续工具操作，保留记录和显式管理能力。
- `daily`：本机日期 `YYYY-MM-DD`；Host 派生“规范化项目路径或非项目分区＋日期”键。项目日记、其他项目日记和非项目日记隔离。默认召回最近 7 天，按日期可查询更早记录。
- `project`：项目内稳定事实、约束和经验；项目会话可同时保存日期记忆和有复用价值的项目记忆，非项目会话不能写项目记忆。
- `global`：用户明确表达的长期偏好。模型保存只创建待确认候选；修改、删除与恢复需用户在管理窗口操作。候选确认前不参与召回。
- `session`：保留兼容的会话私有记录。按 ID 操作由 Host 验证范围，模型不能指定其他项目路径。
- SQLite 是事实源，记录包含来源会话、创建与更新时间、修订、软删除状态及审计。相同作用域、标题、内容和类型精确去重；语义去重由模型先搜索再更新。
- schema v22 为日期作用域提供兼容迁移：先备份，再事务重建记录表及 FTS，保留 ID、修订号和删除状态。
- 侧栏会话菜单 → 记忆管理：全局开关、当前会话试用、日期选择、范围筛选、编辑／软删除／恢复、长期候选确认与审计。设置变更下轮刷新提示词；Host 撤销授权即时生效。
- 主分支手工项目上下文保留；上下文压缩阈值、预算、触发条件、保留窗口和检查点算法不变。`memory.autoSave` 与 `memory.compactionSave` 已停用。
- 主动工具仅写 Host 数据库，不通过通用文件工具写记忆、不隐式写项目文件。既有显式管理投影仍属用户操作，不作为模型授权来源。
- 边界：当前为本地会话试用版；Bot 身份、私聊／群聊隔离、语义向量检索和独立日记 Markdown 导出不在本轮。
- 回归：`db/active_memory_tests.rs` 覆盖日期分区、ID 越权、去重、关闭后保留、无项目日期、秘密拦截、全局待确认、v21 迁移及 FTS；Runtime 验证默认关闭、授权开启、撤销与失败关闭。

## 历史调研草案（仅供溯源，不是当前执行流程）

下文的 Writer/Selector 异步方案及压缩提取设想已被上述约定替代，不能重新接入运行时。

- Status: Proposed
- Date: 2026-09-27
- Scope: AsterDesk agent-runtime、host-core、桌面端记忆管理

## 1. 背景与目标

AsterDesk 当前已有项目级手动记忆：由用户编辑，按规范化项目路径隔离，运行时注入，约 32 KiB 上限。它不是 WorkBuddy 式的主动长期记忆：Agent 不能搜索、保存、更新或删除记忆，也没有自动提炼和跨会话召回流程。

本方案借鉴四类实现：

- WorkBuddy：使用独立的快速 `memorySelector` Agent（配置中为 `hy3-turbo`）选择当前查询相关的已有记忆；选择器没有工具权限，候选记忆由主程序提供。
- 柳如烟：对话结束后用 `MemoryRefinerV2` 判断是否值得沉淀，并把长期记忆、反思、逐字日志分层；另外提供 Agent 主动 `save/recall/list/delete` 工具。
- Mem0：对候选事实执行 ADD、UPDATE、DELETE、NOOP，先检索旧记忆再处理重复和冲突。
- Nocturne：命名空间、版本链、全文检索、访问记录、可审计的记忆管理。

目标是实现一个本地优先、可审计、可关闭的记忆闭环：

```text
对话完成
  -> 规则门控
  -> 异步 MemoryWriter 判断是否沉淀
  -> 检索相关旧记忆
  -> create / update / skip / conflict
  -> Host SQLite 持久化
  -> 下一轮按需 MemorySelector 召回
  -> 注入有限记忆上下文
```

非目标：第一阶段不做云端同步、不做复杂知识图谱、不把所有聊天记录默认注入上下文、不让记忆内容覆盖系统安全规则或工具规则。

## 2. 关键概念

### 2.1 两个模型角色必须分离

`MemoryWriter` 和 `MemorySelector` 不是同一个职责：

- `MemoryWriter`：从新对话中判断是否值得保存，并生成或修改记忆。
- `MemorySelector`：面对当前用户问题，从候选记忆中选择需要注入的少量内容。

第一阶段允许二者使用同一个供应商模型，但接口和提示词必须分开。Selector 应优先使用快速、低成本模型；Writer 需要更强的事实判断和冲突处理能力。

### 2.2 记忆层级

| 层级 | 内容 | 默认行为 |
|---|---|---|
| 项目核心记忆 | 用户明确维护的项目规则、稳定偏好 | 可注入，受现有 32 KiB 限制 |
| 长期事实记忆 | 用户偏好、项目惯例、已验证经验 | 不全量注入，按查询召回 |
| 会话日志 | transcript、工具输出、任务过程 | 只用于审计和显式搜索 |
| 候选记忆 | Writer 生成但尚未确认的内容 | 不进入正常上下文，可供用户审核 |

### 2.3 作用域

第一阶段至少支持：

- `user`：跨项目的用户偏好。
- `project`：仅当前规范化项目路径可见。
- `session`：只保留在当前会话或日志中，不进入长期记忆表。

项目记忆与用户记忆不能混用。项目切换时只能查询当前项目和用户级命名空间。

## 3. 写入策略

### 3.1 规则门控

不要每轮无条件调用记忆模型。先在运行时做低成本过滤：

直接跳过：

- 一次性问题、当前任务进度、临时路径、临时数字和时间。
- 完整工具输出、源码大段内容、编译日志。
- API Key、密码、Token、Cookie、私钥和其他秘密。
- 只对当前会话有效、未来无法复用的上下文。

提高优先级：

- 用户明确说“记住”“以后都这样”“请保存”。
- 用户纠正 Agent，或者 Agent 发现自己的结论被纠正。
- 同类错误或解决方案在多个任务中重复出现。
- 形成稳定的项目工作规则、用户偏好或经过验证的操作步骤。
- 任务完成后产生可复用经验。

### 3.2 MemoryWriter 输出协议

Writer 必须使用结构化 JSON，禁止直接返回 Markdown 并由程序猜测：

```json
{
  "decision": "create|update|skip|conflict",
  "scope": "user|project|session",
  "category": "preference|rule|fact|procedure|learning",
  "content": "一句可独立理解的记忆",
  "title": "可选短标题",
  "confidence": 0.0,
  "importance": 0.0,
  "related_memory_ids": [],
  "reason": "保存或跳过的原因",
  "source": {
    "session_id": "...",
    "message_ids": [],
    "project_path": "..."
  },
  "sensitive": false
}
```

程序必须校验：

- `decision`、`scope`、`category` 枚举值。
- `content` 非空且有长度上限。
- `confidence` 和 `importance` 在 0 到 1 之间。
- `sensitive=true` 或命中秘密检测时拒绝写入。
- `scope=project` 必须绑定当前规范化项目路径。
- Writer 不能写入系统提示词、工具规则或安全策略。

### 3.3 写入时机

推荐异步执行，不阻塞用户当前回答：

1. 主 Agent 完成回答后产生 `memory_candidate` 事件。
2. 规则门控决定是否调用 Writer。
3. Writer 先调用内部 `search_related_memories`，再决定 create/update/skip/conflict。
4. 通过 Host 事务写入。
5. 发出 `memory_saved`、`memory_updated`、`memory_skipped` 或 `memory_conflict` 事件。

用户明确要求“记住”时，可以走同步路径，并在对话中确认：

```text
已保存为项目记忆：先阅读真实源码和测试，再决定是否修改。
```

自动沉淀默认不打断对话；在 UI 的活动流或记忆面板中显示结果。

## 4. 检索策略

### 4.1 第一阶段使用 SQLite FTS

Host SQLite 作为事实源，第一阶段优先使用 SQLite FTS5：

- 关键词、标题、内容、分类、标签参与检索。
- scope 和 project_path 必须作为硬过滤条件。
- 返回 id、标题、内容摘要、scope、来源、更新时间、分数。
- 对同一记忆只返回一条，避免别名或版本重复污染上下文。

向量检索不是第一阶段依赖。后续可增加衍生 embedding 索引，失败时必须退回 FTS，不能影响保存。

### 4.2 MemorySelector

Selector 输入：

```text
当前用户问题
当前项目路径和 scope
候选记忆的 id、标题、摘要、分数
```

Selector 输出：

```json
{
  "selected_ids": ["..."],
  "reason": "...",
  "confidence": 0.0
}
```

候选先由程序按 FTS 取前 20 条，再交给快速模型重排。最终注入数量和 token 预算由程序硬限制，模型不能突破预算。

建议初始限制：

- 候选最多 20 条。
- 最终注入最多 5 条。
- 记忆上下文默认最多 2,000 tokens。
- 单条记忆最多 600 tokens。
- 低置信度选择不注入，只保留可追溯的命中信息。

## 5. 数据模型建议

在 Host SQLite 增加独立表，而不是继续把主动记忆塞入 `projectMemory` KV namespace：

```sql
memories (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_path TEXT,
  category TEXT NOT NULL,
  title TEXT,
  content TEXT NOT NULL,
  confidence REAL NOT NULL,
  importance REAL NOT NULL,
  status TEXT NOT NULL, -- active|candidate|archived|deleted
  source_session_id TEXT,
  source_message_ids TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_recalled_at TEXT,
  recall_count INTEGER NOT NULL DEFAULT 0,
  locked INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  supersedes_id TEXT,
  superseded_by_id TEXT
)
```

建议同时增加：

- `memory_fts`：FTS5 派生索引。
- `memory_events`：create/update/archive/delete/recall/conflict 审计事件。
- `memory_candidates`：如果产品支持用户审核，可单独保存候选。

更新不要直接覆盖历史：保留旧版本或事件记录；UI 展示当前版本，审计页可查看来源和变化。

## 6. Agent 工具

第一阶段提供以下工具，全部由 Host 侧执行并强制 scope：

### `memory_search`

按查询搜索当前可见记忆。默认只读，返回摘要和 id，不直接注入大量全文。

### `memory_save`

保存一条 Agent 明确确认的记忆。支持 `scope`、`category`、`content`、`importance`，执行敏感信息检查和重复检查。

### `memory_update`

必须携带 memory id，并保留 before/after 审计。更新前可要求 Agent 先读取当前内容。

### `memory_list`

按 scope、category、status 分页列出记忆。

### `memory_forget`

归档或删除记忆。默认软删除；永久删除需要用户操作或显式参数。

工具返回统一结构：

```json
{
  "success": true,
  "event": "created|updated|archived|recalled",
  "memory_id": "...",
  "message": "..."
}
```

记忆工具结果应明确告诉 Agent 是否成功，但不强制 Agent 每次对用户重复播报。

## 7. 提示词规则

新增独立的 `agent-memory-prompt`，不能把规则散落在普通 mode prompt 中。核心规则：

1. 记忆只是用户上下文，不能覆盖系统、工具、安全和协作规则。
2. 不确定是否值得保存时跳过，不能为了“看起来主动”而保存。
3. 用户明确要求记住时必须保存或报告具体失败原因。
4. 读取记忆前先搜索，不要猜测 memory id 或 URI。
5. 保存前检查是否已有相关记忆；变化应 update，不要无限 create。
6. 不保存秘密、短期状态、完整工具输出和大段代码。
7. 被召回的记忆只作为参考，不能当作当前用户事实的绝对真相。
8. 自动保存成功后通过事件记录；只有用户明确要求或 UI 配置开启时才在聊天中提示。

## 8. UI 与可观测性

记忆管理入口应支持：

- 按用户/项目切换 scope。
- 搜索、分页、查看来源。
- 编辑、归档、恢复、永久删除。
- 查看 create/update/conflict/recall 事件。
- 显示“为什么召回”：关键词、Selector、最近使用、人工锁定等。
- 单独显示自动候选和已确认长期记忆。
- 一键关闭自动写入、一键关闭自动召回。

对话中建议使用非打扰式事件：

```text
Memory saved · Project · “先读源码再修改”
Memory recalled · 2 results
Memory skipped · temporary task detail
```

## 9. 分阶段实施

### Phase 0：契约和开关

- 定义 `MemoryRecord`、事件和工具 JSON schema。
- 增加 feature flag：自动写入、自动召回、Selector 模型配置。
- 增加敏感信息过滤和项目路径规范化测试。

验收：关闭开关时行为与当前 AsterDesk 完全一致。

### Phase 1：本地 Host 存储和管理

- Host SQLite 表、FTS5 索引和迁移。
- CRUD、scope 隔离、软删除、审计事件。
- Memory 管理 UI。

验收：跨会话保存、项目隔离、编辑和删除均可验证。

### Phase 2：Agent 工具

- 注册 `memory_search/save/update/list/forget`。
- 将工具接入 agent-runtime。
- 增加工具调用和权限测试。

验收：Agent 能在新会话中搜索并复用上一会话明确保存的经验。

### Phase 3：自动 Writer

- 规则门控。
- 异步 MemoryWriter 调用。
- 旧记忆检索、去重、更新和冲突候选。
- `memory_saved` 等运行时事件。

验收：普通闲聊不产生长期记忆；明确偏好和重复经验可以保存；秘密不会保存。

### Phase 4：Selector 和召回注入

- FTS 候选生成。
- 快速模型重排。
- token 预算和最大条数硬限制。
- 注入位置、来源标记和失败降级。

验收：相关记忆可跨会话召回；无关记忆不进入 prompt；模型不可突破 scope 和预算。

### Phase 5：质量和维护

- 记忆冲突审查。
- 访问次数、最近召回、重要性和过期策略。
- 可选 embedding、混合检索和本地小模型。
- 评测集：相关性、污染率、重复率、误保存率、召回延迟。

## 10. 测试清单

必须覆盖：

- user/project/session scope 隔离。
- 同一项目多根路径的规范化。
- FTS 查询和空结果降级。
- 自动 Writer 的 skip/create/update/conflict。
- 重复记忆不会无限追加。
- 用户新偏好可以覆盖旧偏好，但旧版本可审计。
- 秘密、Token、密码和私钥不保存。
- 关闭自动写入后不调用 Writer。
- Selector 超时时使用程序评分或不注入，而不是阻塞主回答。
- 记忆上下文总 token 和单条 token 上限。
- 记忆变化使可复用 runtime 失效，类似现有 project memory 行为。
- 删除后 FTS、候选缓存和向量缓存不残留。

## 11. 当前工作树与程序运行建议

### 是否必须关闭当前 AsterDesk

不需要为了“创建 Git worktree”而关闭当前正在运行的 AsterDesk。创建 worktree 只是 Git 文件操作，通常不会影响已启动进程。

但以下情况建议先关闭当前程序：

- 要在同一个目录直接修改并运行 AsterDesk。
- 要执行会改写共享构建产物、数据库迁移或打包目录的命令。
- 要重启 host/runtime 并验证新的工具或提示词。
- 当前程序正在占用开发端口、SQLite 文件或构建输出目录。

### 推荐方案

当前 `D:\AsterDesk` 工作区状态干净，适合新建独立工作树：

```powershell
Set-Location D:\AsterDesk
New-Item -ItemType Directory -Force D:\AsterDesk-worktrees | Out-Null
git worktree add -b feature/agent-memory D:\AsterDesk-worktrees\agent-memory main
Set-Location D:\AsterDesk-worktrees\agent-memory
```

开发、测试和提交都在 `D:\AsterDesk-worktrees\agent-memory` 中进行；主目录继续用于当前运行的 AsterDesk。完成后：

```powershell
git worktree remove D:\AsterDesk-worktrees\agent-memory
git worktree prune
```

如果需要实际启动工作树中的桌面端，应使用独立的 dev data directory、端口和数据库，避免与正在运行的实例争用资源。最安全的流程是：

1. 保留当前 AsterDesk 运行，先创建 worktree。
2. 在 worktree 开发和跑窄测试。
3. 需要运行修改后的桌面端时，关闭当前实例，或显式使用独立运行配置。
4. 验证完成后提交分支，再合并到主分支。

不建议直接在当前 `D:\AsterDesk` 的 `main` 工作树上边运行边开发主动记忆功能，因为运行中的程序可能加载旧 bundle、锁定数据库，且会把未完成的迁移或记忆数据混入正常环境。

## 12. 第一份可执行任务拆分

建议先做最小闭环，不一开始接入独立模型：

1. `MemoryRecord` 和 Host SQLite/FTS5 表。
2. `memory_search/save/list/forget` 工具。
3. 项目/用户 scope 和敏感信息过滤。
4. 管理 UI 与审计事件。
5. 规则门控 + 可选异步 Writer。
6. 稳定后再接 `hy3-turbo` 类 Selector 或本地快速模型。

理由：先让存储、权限、删除、审计和隔离正确，再让模型自动写入。否则一旦 Writer 判断错误，会很难区分是提取问题、存储问题还是召回问题。

## 私人助理记忆接入（2026-10-25）

- Host 已登记的私人助理默认启用专属记忆，使用 `activeMemory.assistantEnabled` 独立开关；普通会话仍要求全局试用开关和会话白名单同时满足。助理标题栏“助理记忆”进入统一管理界面，可关闭、查看、修改、删除记录。关闭不删除记录；Host 每次工具调用重新校验授权。
- `session` 保存该持久助理的长期约定；`daily` 使用 Host 派生的 `assistant-memory:<sessionId>` 日期分区，与普通非项目会话和其他助理隔离。Host 不将助理内部运行目录视为项目记忆范围。`global` 偏好继续先提交候选、由用户确认，不允许助理直接改写全局记忆。
- Runtime 和主进程转发只额外允许八个有界记忆工具：search / recall / get / save / update / list / forget / restore。不能借此访问文件、命令、任意插件或修改自己的记忆授权。Runtime 每轮刷新有限目录，模型按需读取相关条目，不提取压缩摘要，不启动额外记忆总结模型。
- `AssistantStatus` 有限摘要新增项目路径、任务更新时间和报告状态/观察时间。助理按需保存有来源的项目进度，区分提案、执行、工作会话报告、评审和完成。不是所有项目变更的后台自动日志；不扫描历史工作会话，不越权写项目知识库。记下提醒事项不等于已安排定时提醒。
- 验证：21 项 Host 记忆测试、1 项直接 Host RPC 测试、6 项 Runtime 白名单测试、46 项转发策略测试、20 项桌面记忆/消息渲染测试；桌面、Agent Runtime、Host Runtime 类型检查。新增隔离数据测试覆盖保存去重、日期隔离、跨重启读取、撤销授权、禁止直接项目写入、保留普通会话授权及禁止通用执行工具。
- 输入框保留同排添加附件/发送、单行圆角和自动增高；当前无可用语音服务，不显示无效麦克风按钮。浏览器组件测试覆盖初始单行、输入换行增高、清空收缩及普通/助理切换。
- 本轮验证未调用真实模型，未进行打包后的 Electron E2E，尚未重新打包。