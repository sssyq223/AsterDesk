/**
 * Presentation-only multi-bubble splitter for personal assistant replies.
 *
 * Short conversational replies (2-4 plain paragraphs) render as consecutive
 * chat bubbles for a natural IM cadence, while structured reports, lists,
 * headings, tables, quotes, and code blocks remain inside a single cohesive
 * card. Underlying UiMessage persistence, copy, search, and LLM context stay
 * one complete message.
 */

const MAX_BUBBLES = 4;
const MAX_TOTAL_CHARS = 600;
const MAX_PARAGRAPH_CHARS = 260;

const STRUCTURAL_MARKDOWN_PATTERNS = [
  /```|~~~/,
  /^\s*#{1,6}\s/m,
  /^\s*(?:[-*+]|\d+[.)])\s/m,
  /^\s*>\s/m,
  /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/m,
  /^\s*\|.+\|\s*$/m,
  /^\s*\*\*[^*\n]{1,60}\*\*(?:[:：]|\s*$)/m,
];

export function splitAssistantChatBubbles(content: string, maxBubbles = MAX_BUBBLES): string[] {
  const normalized = content.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];
  if (maxBubbles <= 1 || normalized.length > MAX_TOTAL_CHARS) return [normalized];
  if (STRUCTURAL_MARKDOWN_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return [normalized];
  }
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (paragraphs.length < 2 || paragraphs.length > maxBubbles) {
    return [normalized];
  }
  if (paragraphs.some((segment) => segment.length > MAX_PARAGRAPH_CHARS)) {
    return [normalized];
  }
  return paragraphs;
}

/**
 * Cap total visible assistant bubbles across a whole turn (combining ReAct
 * tool-step messages and intra-message paragraph splits) to at most 4 bubbles.
 */
export function splitAssistantTurnBubbles(
  contents: readonly string[],
  maxTurnBubbles = MAX_BUBBLES,
): string[][] {
  let remainingExtra = Math.max(0, maxTurnBubbles - contents.length);
  return contents.map((content) => {
    const budget = 1 + remainingExtra;
    const bubbles = splitAssistantChatBubbles(content, budget);
    if (bubbles.length > 1) {
      remainingExtra = Math.max(0, remainingExtra - (bubbles.length - 1));
    }
    return bubbles;
  });
}
