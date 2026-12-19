# Agent Memory 分支：私人助理能力审查报告

> 历史文档（2026-12-19 注）：本文记录当时分支上的能力审查结论，其中“工作会话与独立评审会话两阶段流程”和“用户显式确认完成”已于后续移除。当前行为见 [assistant-capability-matrix.md](assistant-capability-matrix.md)：工作会话结束即进入 completed 终态，不再有独立评审阶段和用户验收动作。

## 1. 审查目的

本文审查 `feature/agent-memory` 分支当前已经实现的私人助理、记忆、跨会话协作和任务编排能力，重点回答以下问题：

1. 现有能力是否只是设计文档，还是已经形成真实运行闭环；
2. 记忆、跨会话协调和权限边界是否需要从零建设；
3. 当前测试阶段真正缺少的能力是什么；
4. 哪些缺口会影响安全性、可审计性和长期运行；
5. 后续工作应当按照什么优先级推进。

本轮按只读代码审查处理，没有修改运行代码，也没有清理或覆盖工作树中的未提交内容。

---

## 2. 总体结论

`feature/agent-memory` 已经不是简单的聊天记忆或概念验证，而是具备以下基础能力的可运行协调内核：

- Host 持有的永久助理身份；
- Runtime 工具白名单与 Host 权限策略双重限制；
- `daily`、`project`、`global`、`session` 分层记忆；
- SQLite 权威存储、FTS 检索、revision 冲突控制、软删除和审计；
- 助理跨项目会话目录及受控读取；
- 独立任务账本和真实任务状态机；
- 工作会话与独立评审会话两阶段流程；
- 原子落盘、稳定幂等键、有限重试和重启恢复；
- 暂停、取消、定时汇报和通知补发；
- 评审结束后仍由用户显式确认完成。

因此，后续工作不应再以“补一个记忆系统”或“补一个跨会话协调器”为目标。当前更准确的判断是：

> 系统已经具备可靠的“单任务 → 单执行会话 → 独立评审 → 用户确认”闭环，但距离长期运行的多 Agent 总助理，还缺少评审权限硬隔离、结构化验收、任务级权限等待、授权续期和历史归档。

当前最重要的工作不是继续扩充人格提示词，而是把关键状态和安全约束下沉为 Host 可以验证的结构化规则。

---

## 3. 已确认成立的核心能力

### 3.1 助理身份与硬边界

当前助理身份不是由模型请求参数决定，而是由 Host 保存和派生。普通会话不能通过伪造参数获得助理能力。

主要证据：

- `crates/host-core/src/assistant_identity.rs`
- `packages/agent-runtime/src/assistant-tool-policy.ts`
- `packages/host-runtime/src/assistant-host-policy.ts`
- `packages/agent-runtime/src/assistant-prompt.ts`

安全边界采用两层拒绝：

1. Runtime 只向助理暴露允许的管理工具；
2. Host 再次验证真实会话身份、作用域和权限。

这意味着人格或提示词只能影响表达与协调偏好，不能改变权限、安全策略和确认要求。

### 3.2 分层记忆与访问控制

当前记忆不是把全部历史对话直接放进模型上下文，而是采用分层存储和按需检索：

- `daily`
- `project`
- `global`
- `session`

主要证据：

- `crates/host-core/src/db/memory.rs`
- `crates/host-core/src/db/active_memory_tests.rs`
- `packages/agent-runtime/src/active-memory.ts`
- `packages/agent-runtime/src/memory-lifecycle.ts`

已确认能力包括：

- Host 派生作用域；
- SQLite 作为权威数据源；
- revision 冲突控制；
- 软删除；
- 审计记录；
- 秘密信息拦截；
- FTS/BM25 检索；
- global、project、session 分层加权；
- 助理跨项目读取开关；
- 普通工作会话不能跨作用域读取或写入。

这种实现符合本地优先、低成本、可解释和可审计的产品方向。

### 3.3 跨会话任务协调

任务系统拥有独立于长期记忆和对话压缩的持久账本。

主要证据：

- `apps/desktop/electron/main/services/assistant-tasks.ts`
- `apps/desktop/electron/main/services/assistant-controller.ts`
- `apps/desktop/electron/main/services/session-collaboration.ts`
- `packages/shared/src/assistant-tasks.ts`

当前任务状态包括：

- `pending`
- `selecting`
- `dispatching`
- `running`
- `reviewing`
- `retry_wait`
- `needs_confirmation`
- `paused`
- `cancelling`
- `completed`
- `cancelled`

已确认的可靠性措施包括：

- 任务先原子落盘，再对外确认；
- 使用稳定幂等键，降低回执丢失后重复派工风险；
- 控制器串行推进状态；
- 支持重启恢复；
- 支持有限重试；
- 暂停任务不会继续派工；
- 取消状态可以跨重启保留；
- 通知失败可以补发；
- 工作完成后进入独立评审；
- 评审完成后只进入 `needs_confirmation`；
- 只有用户显式确认，任务才进入 `completed`。

这部分不是单纯依赖模型自觉，而是已经形成真实状态机。

---

## 4. P0：发布“独立只读评审”前必须解决

### 4.1 评审只读尚未成为 Host 硬边界

#### 现状

控制器会在评审消息中要求评审者不要修改项目，但执行阶段和评审阶段实际复用了同一个任务授权模型。

相关位置：

- `apps/desktop/electron/main/services/assistant-controller.ts`
- `crates/host-core/src/session_collaboration/task_grants.rs`

当前 task grant 主要包含：

- 任务标识；
- 项目路径；
- 目标会话；
- 模型限制；
- 权限上限；
- 有效期。

尚未包含：

- `phase`
- `readOnly`
- `allowedOperations`
- `reviewOf`

Host 也没有基于任务阶段拒绝评审会话写文件、执行破坏性命令或创建提交。

#### 风险

如果评审会话原本具有写权限，它在技术上仍然能够修改被评审项目。“不要修改”目前主要属于提示词约束，而不是不可绕过的权限规则。

这与系统宣称的“独立只读评审”存在差距。

#### 建议

将授权拆分为两种：

```ts
type AssistantTaskGrant = {
  taskId: string;
  phase: "work" | "review";
  targetSessionId: string;
  projectPath: string;
  dispatchKey: string;
  readOnly: boolean;
  allowedOperations: string[];
  expiresAt: number;
};
```

规则建议：

- `workGrant`：按任务需要授予受限读写权限；
- `reviewGrant`：Host 强制只读；
- grant 绑定 `taskId + phase + dispatchKey + targetSessionId`；
- 评审阶段禁止写文件、删除文件、执行破坏性命令和创建提交；
- 即使模型忽略提示词，Host 也必须拒绝操作。

必须增加的测试：

1. 评审会话尝试写文件，Host 拒绝；
2. 评审会话尝试删除文件，Host 拒绝；
3. 评审会话尝试创建提交，Host 拒绝；
4. 工作阶段 grant 不能被复用于评审阶段；
5. 其他会话不能复用目标会话的 grant。

---

## 5. P1：当前测试阶段应优先补齐

### 5.1 缺少任务级 `waiting_user` / `needs_permission` 闭环

#### 现状

任务状态中没有明确表达以下情况：

- 执行者正在申请额外权限；
- 某个命令需要用户确认；
- 某个路径需要临时授权；
- 权限请求已被拒绝或撤销；
- 任务因等待用户决定而暂停。

工作会话如果卡在权限确认上，总助理看到的仍可能只是笼统的 `running`。

#### 建议

增加任务状态：

- `waiting_user`
- 或更具体的 `needs_permission`

增加结构化权限请求：

```ts
type AssistantPermissionRequest = {
  id: string;
  taskId: string;
  sessionId: string;
  capability: string;
  target?: string;
  reason: string;
  createdAt: number;
  expiresAt?: number;
  status: "pending" | "approved" | "denied" | "expired" | "revoked";
};
```

桌面任务卡应支持：

- 查看申请原因和目标；
- 批准一次；
- 在本任务内批准；
- 拒绝；
- 撤销；
- 过期后重新申请。

还应明确：等待用户期间是否暂停任务超时、重试计时和定时汇报计时。

### 5.2 验收结果过度依赖文本摘要

#### 现状

当前主要验收数据是：

- `acceptance: string`
- `workSummary?: string`
- `reviewSummary?: string`

用户最终确认可以防止系统自动误报完成，但自然语言摘要不利于逐项核验和长期审计。

#### 风险

- 执行者可能只描述“已完成”，没有附带产物；
- 评审者可能只给总体结论，没有逐项验证；
- 无法明确区分通过、失败和未验证；
- 测试命令、退出码、截图、文件和提交无法形成稳定关联；
- 后续会话难以可靠复查任务为什么被接受。

#### 建议

增加结构化验收模型：

```ts
type AcceptanceCriterion = {
  id: string;
  description: string;
  required: boolean;
  status: "pending" | "pass" | "fail" | "not_verified";
};

type TaskEvidence = {
  criterionId?: string;
  type: "test" | "artifact" | "diff" | "screenshot" | "manual";
  reference: string;
  command?: string;
  exitCode?: number;
  capturedAt: number;
};

type TaskArtifact = {
  path: string;
  kind: string;
  hash?: string;
  producedBySessionId: string;
};
```

评审者必须逐项返回：

- `pass`
- `fail`
- `not_verified`

文本摘要可以保留，但不应继续作为唯一验收证据。

### 5.3 任务授权过期后缺少续期流程

#### 现状

Host task grant 有明确有效期，并且禁止使用同一个任务 ID 静默延长。这是正确的安全设计。

但控制器会持久保存 grant，尚未看到完整的授权续期闭环：

- 授权即将过期提醒；
- 过期后进入明确任务状态；
- 用户重新授权；
- 新 grant 替换旧 grant；
- 用户拒绝续期后的任务处置。

#### 建议

增加：

- `grant_expiring`
- `needs_reauthorization`
- `grant_expired`

至少应在 UI 中显示：

- 哪项授权已过期；
- 为什么任务不能继续；
- 续期范围；
- 续期时长；
- 拒绝后是暂停还是取消。

授权过期不应只表现为普通派工错误或无限重试。

### 5.4 跨项目读取授权粒度偏粗

#### 现状

`assistantCrossProjectRead` 主要是一个全局开关。访问控制由 Host 派生，这一点是安全的，但启用后的授权范围仍较宽。

当前缺少：

- 项目允许列表；
- 项目拒绝列表；
- 可读取的记忆类型；
- 临时授权期限；
- 敏感项目排除；
- 单次查询确认。

#### 建议

从布尔值升级为策略对象：

```ts
type AssistantCrossProjectReadPolicy = {
  enabled: boolean;
  allowedProjects?: string[];
  deniedProjects?: string[];
  scopes: Array<"project" | "session" | "daily" | "global">;
  expiresAt?: number;
};
```

同时保留以下原则：

- 跨项目读取默认关闭；
- 跨项目写入继续禁止；
- 普通工作会话不能继承助理的跨项目能力；
- 每次读取继续记录审计事件。

### 5.5 长期任务账本缺少归档和导出闭环

#### 现状

控制器对 registration/proposal 设置了历史数量保护上限，但已完成、已取消和已丢弃记录仍会计入总数。

代码提示用户先导出或整理，但当前没有与提示对应的完整产品入口。

#### 风险

长期使用后，即使没有大量活动任务，也可能因为历史累计达到上限而无法创建新任务或新提案。

#### 建议

- 活跃账本与历史账本分离；
- 完成、取消和丢弃记录按时间归档；
- 支持 JSON 导出；
- 只对活跃任务和未处理提案设置硬上限；
- 归档记录继续保留审计索引、摘要和证据引用；
- 清理操作必须显式确认，不得静默删除审计历史。

### 5.6 记忆召回仍以词法匹配为主

#### 现状

记忆检索采用 SQLite FTS/BM25，并叠加作用域权重。这种方案具有本地、可解释、低成本和易审计的优势。

但它对以下场景可能召回不足：

- 同义词和近义表达；
- 用户换一种说法；
- 中文简称、别名和错别字；
- 中英文名称混用；
- 只记得含义，不记得原始关键词。

#### 建议

不要立即引入依赖云端的 embedding。建议按以下顺序推进：

1. 建立真实漏召回测试集；
2. 增加别名表、关键词扩展和中英文归一化；
3. 记录精确率、召回率和错误跨作用域召回；
4. 再评估本地 embedding 与 FTS 混合召回；
5. 无论使用何种召回方式，都必须在 Host 层执行权限过滤；
6. 语义召回结果必须保留原始记录 ID 和来源，便于审计。

---

## 6. P2：能力扩展项

### 6.1 尚未形成完整多执行者任务图

当前任务模型主要支持：

- 一个任务；
- 一个工作会话；
- 一个独立评审会话；
- 有限重试；
- 用户最终确认。

尚未结构化建模：

- `parentTaskId`
- `dependsOn`
- 子任务；
- 多执行者并行；
- 同项目写入互斥；
- 全局并发预算；
- 多结果汇聚；
- 部分成功；
- 降级完成；
- 关键路径和阻塞关系。

因此，当前系统已经可以称为可靠的任务协调器，但还不是完整的多专业 Agent 工作图。

建议在 P0 和 P1 稳定后再扩展，避免过早引入状态爆炸。

### 6.2 状态文档已经落后于实现

`docs/project/features/assistant-task-core-status.md` 仍描述：

- 尚未接入生产入口；
- 没有后台定时器；
- 没有任务工具或 IPC 入口。

但当前代码已经存在：

- Assistant Controller；
- IPC 入口；
- 后台 tick；
- 桌面任务面板；
- 暂停、重试、取消和用户确认操作。

因此，该状态文档已经不能作为发布判断依据。

建议将状态文档改为能力矩阵：

| 能力 | 已实现 | 单元测试 | 集成测试 | 真人/活模型验收 | 已知限制 |
|---|---:|---:|---:|---:|---|
| 任务登记 | 是 | 是 | 是 | 待确认 | 单任务模型 |
| 重启恢复 | 是 | 是 | 是 | 待确认 | 需测试崩溃窗口 |
| 独立评审 | 是 | 是 | 是 | 待确认 | Host 尚未强制只读 |
| 用户确认完成 | 是 | 是 | 是 | 待确认 | 验收证据未结构化 |
| 跨项目记忆读取 | 是 | 是 | 部分 | 待确认 | 授权粒度偏粗 |

---

## 7. 测试与验证结果

本轮执行了以下验证。

### 7.1 任务和控制器专项测试

结果：**13/13 通过**。

覆盖内容包括：

- 工作派发；
- 独立评审；
- 用户显式确认完成；
- 持久汇报；
- 防止重复登记；
- 离线登记恢复；
- 持久幂等 ID；
- 会话复用确认；
- 暂停后不继续派工；
- 取消跨重启保存；
- 损坏账本拒绝继续；
- 助理身份防伪；
- 提案数量限制。

### 7.2 Agent Runtime 聚焦测试

结果：**264/264 通过**。

验证范围包含：

- Runtime 主流程；
- 助理工具策略；
- Active Memory 目录能力。

### 7.3 Rust Host 专项测试

结果：

- Active Memory：**14 通过**；
- Task Grants：**8 通过**；
- Assistant Identity：**3 通过**。

### 7.4 Desktop 验证

- Desktop TypeScript typecheck：**通过**；
- `git diff --check`：**通过**；
- Assistant Menu：**4/4 通过**。

一个较大的 UI 混合测试批次曾出现单条源码文本断言失败。单独运行当前 `AssistantMenu` 测试全部通过，问题更接近测试仍依赖旧组件位置，而不是运行逻辑崩溃。

这也说明部分 UI 测试过于依赖源码字符串和文件组织方式，后续应逐步改成行为测试。

---

## 8. 推荐实施顺序

### 第一阶段：安全边界

1. 为 work/review 建立不同的 Host grant；
2. Host 强制评审阶段只读；
3. 增加越权写入、删除和提交测试；
4. 明确 grant 过期后的拒绝行为。

### 第二阶段：状态与验收闭环

1. 增加 `waiting_user` / `needs_permission`；
2. 建立结构化权限请求；
3. 增加 `acceptanceCriteria`；
4. 增加 `evidence` 和 `artifacts`；
5. 评审者逐项返回 `pass/fail/not_verified`；
6. 用户确认界面直接展示验收证据。

### 第三阶段：长期运行

1. 建立授权续期流程；
2. 细化跨项目读取策略；
3. 分离活跃账本和历史账本；
4. 增加任务归档与 JSON 导出；
5. 更新过时的实现状态文档。

### 第四阶段：体验增强

1. 建立记忆漏召回测试集；
2. 增加别名和关键词扩展；
3. 评估本地混合语义召回；
4. 完成真实模型和真人端到端验收。

### 第五阶段：多 Agent 扩展

1. 子任务和父任务；
2. 任务依赖图；
3. 多执行者并行；
4. 同项目写入互斥；
5. 并发预算；
6. 结果汇聚和部分成功。

---

## 9. 建议的发布门槛

在把当前能力描述为“可靠的个人助理任务协调”前，建议至少满足：

- [ ] 评审只读由 Host 强制执行；
- [ ] 工作 grant 和评审 grant 不可互换；
- [ ] 权限请求能进入任务级等待状态；
- [ ] 授权过期不会退化成无限重试；
- [ ] 每个验收项都有明确结论；
- [ ] 测试、产物和差异可以作为结构化证据展示；
- [ ] 取消失败、Host 重启和未知派工结果均有端到端测试；
- [ ] 跨项目读取可以限制项目和有效期；
- [ ] 历史账本达到上限前可以归档和导出；
- [ ] 使用真实模型完成至少一轮执行、评审和用户确认测试；
- [ ] 状态文档与当前实现保持一致。

在把能力进一步描述为“多 Agent 总助理”前，还应满足：

- [ ] 支持子任务和依赖关系；
- [ ] 支持多执行者受控并行；
- [ ] 支持同项目写入冲突治理；
- [ ] 支持全局并发预算；
- [ ] 支持多个执行结果的结构化汇聚。

---

## 10. 最终判断

当前分支的主体架构方向正确，而且基础可靠性明显高于普通的聊天式助理实现。

不需要重复建设的部分包括：

- 助理身份；
- 分层记忆；
- 跨会话目录；
- 任务持久化；
- 重启恢复；
- 独立评审流程；
- 用户最终确认；
- Runtime 与 Host 双层拒绝。

当前最值得投入的工作是：

> 将评审权限、用户等待、授权续期和验收证据从自然语言约定，进一步下沉为 Host 可验证、UI 可操作、账本可审计的结构化能力。

完成这些工作后，AsterDesk 才会从“已经能协调任务”进一步进入“可以长期放心托付任务”的阶段。
