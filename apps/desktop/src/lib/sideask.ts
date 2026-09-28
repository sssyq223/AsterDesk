const SIDEASK_STOP_WORDS = new Set([
  "什么", "什么是", "怎么", "如何", "为什么", "解释", "说明", "介绍",
  "这个", "那个", "一下", "一下子", "不懂", "理解", "请问", "请给出",
]);

/**
 * Keep SideAsk anchored to the phrase the user meant. Older records may have
 * stored the whole assistant answer as `selectedText`; discard that broad
 * value and recover a short phrase from the question that appears in the
 * source answer (for example, “什么是PocketShop” -> “PocketShop”).
 */
export function resolveSideAskSelection(
  sourceText: string | undefined,
  question: string | undefined,
  selectedText?: string,
): string | undefined {
  const source = (sourceText || "").replace(/\s+/g, " ").trim();
  const candidate = selectedText?.replace(/\s+/g, " ").trim();
  if (candidate && candidate.length <= 160 && source.includes(candidate)) {
    return candidate;
  }
  if (!source || !question) return undefined;

  const tokens = question.match(/[A-Za-z][A-Za-z0-9._-]+|[\u3400-\u9fff]{2,}/g) ?? [];
  const matches = tokens
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !SIDEASK_STOP_WORDS.has(token))
    .filter((token, index, all) => all.indexOf(token) === index)
    .filter((token) => source.includes(token));
  return matches.sort((left, right) => right.length - left.length)[0];
}
