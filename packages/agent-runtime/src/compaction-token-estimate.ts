/**
 * Shared compaction heuristic: four ASCII code units per token, one token per
 * non-ASCII UTF-16 code unit. This deliberately matches cached-summary sizing,
 * including surrogate pairs; it is not a model tokenizer or usage calibration.
 */
export function estimateTextSizeTokens(size: { length: number; nonAscii: number }): number {
  return Math.ceil((size.length - size.nonAscii) / 4) + size.nonAscii;
}

/** Estimate a serialized summary prompt or carried summary without copying it. */
export function estimatePromptTextTokens(text: string): number {
  let nonAscii = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) > 127) nonAscii++;
  }
  return estimateTextSizeTokens({ length: text.length, nonAscii });
}
