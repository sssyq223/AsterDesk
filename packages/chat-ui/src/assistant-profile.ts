export type AssistantReplyStyle = "" | "direct" | "warm" | "technical";

export interface AssistantProfileCard {
  userAddress: string;
  replyStyle: AssistantReplyStyle;
  schedule: string;
  toolRules: string;
  customNotes: string;
}

export const ASSISTANT_REPLY_STYLE_OPTIONS: ReadonlyArray<{
  id: Exclude<AssistantReplyStyle, "">;
  label: string;
  description: string;
  promptLine: string;
}> = [
  {
    id: "direct",
    label: "简短直给",
    description: "先给结论、少铺垫、直接给可执行建议",
    promptLine: "简短直给（先给结论、少铺垫、直接给可执行建议）",
  },
  {
    id: "warm",
    label: "温和陪伴",
    description: "语气松弛友善，像靠谱朋友自然聊",
    promptLine: "温和陪伴（语气松弛友善，像靠谱朋友自然聊）",
  },
  {
    id: "technical",
    label: "偏技术",
    description: "保留关键技术依据、取舍和边界条件",
    promptLine: "偏技术（保留关键技术依据、取舍和边界条件）",
  },
];

const BLOCK_START = "[用户画像与偏好]";
const BLOCK_END = "[/用户画像与偏好]";

const STYLE_BY_LABEL: Record<string, Exclude<AssistantReplyStyle, "">> = {
  简短直给: "direct",
  温和陪伴: "warm",
  偏技术: "technical",
};

function cleanSingleLine(value: string, maxLength: number): string {
  return value.replace(/[\r\n]+/g, " ").trim().slice(0, maxLength);
}

export function emptyAssistantProfileCard(): AssistantProfileCard {
  return {
    userAddress: "",
    replyStyle: "",
    schedule: "",
    toolRules: "",
    customNotes: "",
  };
}

export function hasStructuredProfileFields(card: AssistantProfileCard): boolean {
  return Boolean(
    card.userAddress.trim() ||
    card.replyStyle ||
    card.schedule.trim() ||
    card.toolRules.trim(),
  );
}

/**
 * Losslessly parse a persisted `assistantPersona` string into the visual
 * profile card fields plus any remaining free-form persona notes.
 */
export function parseAssistantProfileCard(raw: string): AssistantProfileCard {
  const normalized = (raw ?? "").replace(/\r\n?/g, "\n");
  const startIdx = normalized.indexOf(BLOCK_START);
  const endIdx = startIdx === -1 ? -1 : normalized.indexOf(BLOCK_END, startIdx + BLOCK_START.length);
  if (startIdx === -1 || endIdx === -1) {
    return { ...emptyAssistantProfileCard(), customNotes: normalized.trim() };
  }

  const blockBody = normalized.slice(startIdx + BLOCK_START.length, endIdx);
  const before = normalized.slice(0, startIdx).trim();
  const after = normalized.slice(endIdx + BLOCK_END.length).trim();
  const customNotes = [before, after].filter(Boolean).join("\n\n");

  const card: AssistantProfileCard = { ...emptyAssistantProfileCard(), customNotes };
  for (const rawLine of blockBody.split("\n")) {
    const line = rawLine.trim().replace(/^[-*]\s*/, "");
    if (!line) continue;
    if (line.startsWith("称呼：")) {
      card.userAddress = line.slice("称呼：".length).trim();
    } else if (line.startsWith("回复风格：")) {
      const value = line.slice("回复风格：".length).trim();
      const matched = Object.entries(STYLE_BY_LABEL).find(([label]) => value.startsWith(label));
      if (matched) card.replyStyle = matched[1];
    } else if (line.startsWith("作息时间：")) {
      card.schedule = line.slice("作息时间：".length).trim();
    } else if (line.startsWith("常用工具规则：")) {
      card.toolRules = line.slice("常用工具规则：".length).trim();
    }
  }
  return card;
}

/**
 * Serialize the visual profile card and free-form notes back into a readable
 * `assistantPersona` string compatible with existing Host storage and prompts.
 */
export function serializeAssistantProfileCard(card: AssistantProfileCard): string {
  const lines: string[] = [];
  const address = cleanSingleLine(card.userAddress, 40);
  const schedule = cleanSingleLine(card.schedule, 120);
  const toolRules = cleanSingleLine(card.toolRules, 300);
  const styleOption = ASSISTANT_REPLY_STYLE_OPTIONS.find((opt) => opt.id === card.replyStyle);

  if (address) lines.push(`- 称呼：${address}`);
  if (styleOption) lines.push(`- 回复风格：${styleOption.promptLine}`);
  if (schedule) lines.push(`- 作息时间：${schedule}`);
  if (toolRules) lines.push(`- 常用工具规则：${toolRules}`);

  const notes = card.customNotes.trim();
  if (!lines.length) return notes;
  const block = [BLOCK_START, ...lines, BLOCK_END].join("\n");
  return notes ? `${block}\n\n${notes}` : block;
}
