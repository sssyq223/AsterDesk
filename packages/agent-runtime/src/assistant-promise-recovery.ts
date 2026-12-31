/**
 * Detects a personal-assistant turn that promised an immediate lookup/check
 * (e.g. "好，我这就去查。") and prematurely ended with zero tool calls instead
 * of emitting the tool calls in the same response.
 */

export const ASSISTANT_PROMISE_TURN_NUDGE = [
  "<assistant_action_recovery>",
  "Your last message told the user you were about to check or act, but emitted no tool calls so the turn would have ended prematurely.",
  "Execute the lookup or tool calls right now in this response (optionally alongside a brief acknowledgment), then answer with the real result.",
  "Never end a turn with only a promise to check.",
  "</assistant_action_recovery>",
].join("\n");

const MAX_PROMISE_ONLY_CHARS = 140;

const PROMISE_ACTION_PATTERNS = [
  /(?:我(?:这就|马上|先|现在)?去查|我来查|帮你查一下|去查一下|这就查|我(?:这就|马上|先)?去看|帮你看看|我先搜一下|我这就处理|我马上安排|我这就帮你(?:设置|安排|确认|查询)|收到[，,]?(?:马上|这就)?(?:查|看|安排|处理)|我(?:这就|马上)?去核|我先确认一下|我去确认|这就确认|先回你[：:].{0,24}(?:去查|去看|查一下|确认)|稍等(?:一下)?[，,。！!]?$)/,
  /\b(?:let me (?:check|look|verify|search|find out|pull up)|i(?:'ll| will) (?:check|look into|take a look|verify|search) (?:that|this|now|right away)?|i(?:'m| am) on it|one moment while i check|checking (?:that |this )?now|looking that up)\b/i,
];

const QUESTION_ENDING = /[?？]\s*$/;
const CLARIFICATION_PATTERN = /(?:你指的是|请问|哪个项目|具体是哪|请确认一下你)/;
const COMPLETED_ANSWER_PATTERN = /(?:查了一下|看了下|看了一下|结论如下|结果如下|已经查|已完成|查到了)/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function messageHasToolCall(message: Record<string, unknown>): boolean {
  const content = message.content;
  return (
    Array.isArray(content) &&
    content.some((part) => isRecord(part) && part.type === "toolCall")
  );
}

function extractVisibleAssistantText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is Record<string, unknown> => isRecord(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => String(part.text))
    .join("")
    .trim();
}

export function isAssistantPromiseOnlyTurn(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "assistant") return false;
  if (messageHasToolCall(message)) return false;
  const text = extractVisibleAssistantText(message.content);
  if (!text || text.length > MAX_PROMISE_ONLY_CHARS) return false;
  if (QUESTION_ENDING.test(text) || CLARIFICATION_PATTERN.test(text) || COMPLETED_ANSWER_PATTERN.test(text)) return false;
  return PROMISE_ACTION_PATTERNS.some((pattern) => pattern.test(text));
}
