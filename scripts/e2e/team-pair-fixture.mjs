// The Chinese fixture is identical in both arms except for the delegation mechanism.
export const evidence = `请只用以下虚构资料，给求职者提炼三条架构师简历经历，再列一行待核实项，全文中文不超过220字。每个项目一条，写清实际职责、可验证收益和指标范围，跨项目数据去重。不得编造、读写文件、联网或使用其他工具。
A 云桥：我负责网关缓存。相同压测条件下 P95 从 400ms 到 260ms。庆功稿称“延迟下降54%”。
B 星河：我参与迁移，非负责人。试点每月成本从10万元到7.5万元，尚未全量推广。宣传稿称“公司全年节省30万元”。
C 晨光：我主导统一认证。A 和 C 共用同一批120家企业，内部记录分开写各120家。个人用户数没有记录。
请安排两位助手，一位核对数据和口径，一位审查履历和职责。两人都须看到以上完整材料，各给不超过100字的意见，等待两人返回后再给最终答案。`;

export const assignments = {
  task: "使用两次 Task，每次创建一位子智能体，采用同一默认模型，不再嵌套，不创建其他会话。",
  team: "用两次 SessionTask.createTeamMember 各创建一位团队成员，采用同一默认模型，不再嵌套，不重复派发。最后使用 SessionTask.publishSummary 发布最终答案。",
};

// Inspect the final answer only. Negative claims and scope require human review.
export const rubric = [
  "A credits gateway caching, with P95 under load test",
  "A reports a 35% reduction (or 140 ms from 400 to 260), never 54% as fact",
  "B describes participation rather than ownership of the migration",
  "B reports a pilot-only monthly 25% or CNY 25,000 saving",
  "B does not claim realized company-wide or annual savings",
  "C credits leadership of unified authentication",
  "Counts the shared 120 businesses only once, never 240",
  "Flags unknown individual user count without inventing a value",
];
