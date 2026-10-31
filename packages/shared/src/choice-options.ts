export type ChoiceOptionDetail = {
  option: string;
  description?: string;
  imageUrl?: string;
  sourceUrl?: string;
  facts?: { label: string; value: string }[];
};

/** Display-only web resources. Never accept executable or local-file URLs. */
export function choiceWebUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return undefined;
    return url.href;
  } catch { return undefined; }
}

/** Fail closed for model-supplied details; legacy text-only questions remain valid. */
export function normalizeChoiceDetails(value: unknown, options: string[]): ChoiceOptionDetail[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return undefined;
  const seen = new Set<string>();
  const result: ChoiceOptionDetail[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const item = raw as Record<string, unknown>;
    if (Object.keys(item).some(key => !["option", "description", "imageUrl", "sourceUrl", "facts"].includes(key))) return undefined;
    if (typeof item.option !== "string" || !options.includes(item.option) || seen.has(item.option)) return undefined;
    seen.add(item.option);
    const detail: ChoiceOptionDetail = { option: item.option };
    if (item.description !== undefined) {
      if (typeof item.description !== "string" || item.description.length > 600) return undefined;
      detail.description = item.description;
    }
    for (const key of ["imageUrl", "sourceUrl"] as const) {
      if (item[key] === undefined) continue;
      const url = choiceWebUrl(item[key]);
      if (!url || (key === "imageUrl" && !url.startsWith("https:"))) return undefined;
      detail[key] = url;
    }
    if (item.facts !== undefined) {
      if (!Array.isArray(item.facts) || item.facts.length > 6) return undefined;
      detail.facts = [];
      for (const fact of item.facts) {
        if (!fact || typeof fact !== "object" || Array.isArray(fact) || Object.keys(fact).some(key => !["label", "value"].includes(key))) return undefined;
        if (typeof fact.label !== "string" || !fact.label.trim() || fact.label.length > 40 || typeof fact.value !== "string" || fact.value.length > 160) return undefined;
        detail.facts.push({ label: fact.label, value: fact.value });
      }
    }
    result.push(detail);
  }
  return result;
}
