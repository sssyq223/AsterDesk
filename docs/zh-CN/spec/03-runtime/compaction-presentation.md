# 压缩在转录本中的呈现

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/compaction-presentation) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

本契约补充 `01-ipc-protocol.md`，规定显示位置，而不是构建模型上下文时使用的检查点边界。

## Summary reader

The Desktop compaction receipt opens a wide, viewport-bounded summary dialog.
Its reader uses the existing safe Markdown renderer with diagrams disabled; it
never rewrites, summarizes, or persists a modified version of the checkpoint.
Reading and Markdown-source views share the exact original summary string.
Source view renders text, not HTML.

When the rendered document contains multiple headings, an outline preserves
heading order and nesting. Selecting an entry scrolls to and focuses its heading;
duplicate heading labels have distinct targets. Wide layouts place the outline
beside independently scrollable content. Narrow layouts stack a bounded outline
above the content. Long inline paths wrap, fenced code and wide tables scroll
horizontally, and table cells retain readable widths without expanding the dialog.
These styles are scoped to the summary reader, not ordinary chat Markdown.
Existing fallback notices, receipt metadata, backdrop dismissal, Escape handling,
and blocking-overlay ownership are preserved.

Regression acceptance: open a summary with nested/duplicate headings, a long
path, fenced code and a wide table; follow an outline entry and verify focus;
switch to source and verify exact text; return to reading and verify navigation;
repeat at narrow width and verify the page and dialog do not overflow. Verify
heading-free summaries omit the outline and updated summaries replace its targets.
The mobile process metric retains an empty terminal error as the reply boundary,
so earlier progress text remains a process step, matching Desktop. The empty
error itself contributes no step; a later successful reply remains the final
answer. This projection does not change persisted messages or runtime status.

`ContextCompactionProgress` 的结构为 `{ version: 1, id, throughMessageId, phase, attempt }`。
phase 为 `running`、`failed` 或 `interrupted`；attempt 为正整数。
首次启动时记录当前已持久化的尾部。失败、中断及后续重试均保留同一个 ID 和锚点，即使期间收到了更多消息也是如此。
检查点成功后结束本轮周期；下一次压缩创建新的槽位。

`compaction_start.progress`、`compaction_end.progress`、
`AgentStatus.compactionProgress` 和 `SessionDetail.compactionProgress` 是协议 v11 中新增的可选字段。
由主机拥有的 `session.setCompactionProgress` 接收 `{ sessionId, progress }`，
属于内部维护操作而非模型工具，并拒绝更改待完成操作的身份或锚点。attempt 早于当前值的写入会被忽略。
主机使用现有 KV 表持久化带版本的槽位，无需更改 schema 版本。
启动时将 running 槽位转为 interrupted。删除会清除槽位；替换转录本时，如果锚点被移除，也会清除槽位。

成功的检查点会持久化 `details.presentation: { id, throughMessageId }`，并清除对应的待完成槽位。
显示预览的读取会保留这些小字段。顶层检查点边界仍然是实际覆盖的尾部，可能与显示锚点不同。
UI 标记通过单独的 `contextThroughMessageId` 携带实际边界，供用量统计使用。
待完成进度和显示元数据都不会进入模型历史。没有这些字段的已有检查点仍可读取。
分叉会重新映射已完成操作的显示锚点，但不会继承未完成的操作。

渲染器立即显示启动行，然后在失败、重试和成功时更新同一行。
运行中的标记（`phase` 为 running、failed 或 interrupted）留在所属回合内；
当锚点是开启该回合的用户提示时，它与完成后一样占据该回合的 `parts[0]` 槽位，
因此这一行在运行中与完成后位置不变，不会先出现在用时标题之上再移入回合内。
在所有宽度下都为该行保留一行高度，截断文本并提供可访问的完整标签。
完成后启用摘要对话框。折叠的回合仍然显示这一行；无需第二条压缩活动行。
待完成标记不得影响上下文 token 数量或已完成生成的总量。
迟到的会话或状态快照不得重新打开已完成行、回退 attempt 或移动锚点。
消息投影和压缩投影必须一同绘制。

验证：`node scripts/e2e-compaction-presentation.mjs` 使用真实的事件存储、转录本树、
滚动 hook、CSS 和 Electron，并使用新建的临时配置目录。
它在 1100px 和 420px 宽度下检查失败、重试、完成及过时启动事件期间的 DOM 身份、
单行呈现、固定高度及后续文本位置不变。运行时和主机测试覆盖实际重试覆盖范围、重启、
追加清理、分叉重映射和截断。不会调用真实模型，也不会使用生产配置目录。
