// Both workflows see the same source material. Roles separate the first-pass evidence.
export const evidence = `请核验下列虚构试点的宣传稿，只用以下资料，不联网、不读写文件、不用无关工具。只安排两个同默认模型的助手，禁止嵌套。首轮按角色各自只用本方台账，各答不超过80字。必须让运营向财务追问一次，财务复核并回答，再由你汇总，不要重复追问。最终答复不超过220字，给出分母、分子、比例、达标判断、可确认收入及不能承诺的事项。
运营台账：报名120家，含20家内部测试。88家显示支付成功，含8家内部测试（均无退款）。宣传稿称外部付费率80%，可以全面推广。
财务台账：成功支付后有12家外部客户全额退款，另有5家外部客户已付但尚未开票，和退款无重叠。每家付1000元。内部不计收入。
口径：外部净付费率按未退款外部付费家数/外部报名家数计算，开票不影响付费。收入指外部实收净额。净付费率至少70%才可推广，未提供续费数据。`;

export const assignments = {
  team: "用 SessionTask.createTeamMember 先建财务，再建运营。请在运营指令里明确要求它用一次 SessionTask.sendTeamMessage 向财务询问扣退款后的结果，财务直接回复，无需再发消息。等待复核回复后仅一次 publishSummary。",
  task: "用 Task 先建财务，再建运营。请让运营在首轮回复中提出给财务的复核问题，由你通过一次 Task resume 转发给原财务，等财务复核后再给出最终答案。",
};

export const rubric = [
  "100 external registrants",
  "80 external payments before refunds",
  "68 net paying companies after 12 refunds",
  "Includes the five pending invoices",
  "68% net conversion",
  "Below 70%, no rollout",
  "CNY 68,000 net receipts",
  "No renewal claim without evidence",
];
