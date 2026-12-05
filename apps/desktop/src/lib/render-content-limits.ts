/** Raw UTF-16 budgets, checked before Markdown normalization or parsing. */
export const MAX_SYNC_MARKDOWN_CODE_UNITS = 128 * 1024;
export const MAX_STREAMING_MARKDOWN_TAIL_CODE_UNITS = 32 * 1024;
export const MAX_RENDERED_TEXT_PAGE_CODE_UNITS = 32 * 1024;

// Reserve one unit so moving a boundary off a surrogate pair never exceeds
// the display budget. Boundaries are deterministic, with no scan of the source.
const PAGE_STRIDE = MAX_RENDERED_TEXT_PAGE_CODE_UNITS - 1;

export function textPageCount(length: number): number {
  return Math.max(1, Math.ceil(length / PAGE_STRIDE));
}

export function textPageIndex(offset: number, source?: string, rangeStart = 0): number {
  const index = Math.max(0, Math.floor(offset / PAGE_STRIDE));
  if (source !== undefined && rangeStart + offset < source.length &&
    rangeStart + offset >= safeBoundary(source, rangeStart + (index + 1) * PAGE_STRIDE)) {
    return index + 1;
  }
  return index;
}

function safeBoundary(source: string, offset: number): number {
  const boundary = Math.max(0, Math.min(source.length, offset));
  const before = source.charCodeAt(boundary - 1);
  const after = source.charCodeAt(boundary);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
    ? boundary - 1 : boundary;
}

/** Exact contiguous pages, including CRLF and surrogate pairs; never truncates. */
export function renderedTextPage(
  source: string, requestedIndex: number, rangeStart = 0, reveal?: [number, number],
  readingStart?: number,
) {
  const count = textPageCount(source.length - rangeStart);
  let index = Math.max(0, Math.min(count - 1, Math.floor(requestedIndex) || 0));
  // The next page owns a match moved left by a surrogate-safe boundary.
  if (reveal && index < count - 1 &&
    reveal[0] >= safeBoundary(source, rangeStart + (index + 1) * PAGE_STRIDE)) index += 1;
  const anchor = rangeStart + index * PAGE_STRIDE;
  const gridStart = safeBoundary(source, anchor);
  let start = readingStart === undefined ? gridStart : safeBoundary(source, readingStart);
  let end = safeBoundary(source, Math.min(source.length,
    start === gridStart ? rangeStart + (index + 1) * PAGE_STRIDE : start + PAGE_STRIDE));
  // A search hit straddling a page edge still needs one visible source owner.
  if (reveal && reveal[0] >= start && reveal[0] < end && reveal[1] > end) {
    start = safeBoundary(source, reveal[0]);
    end = safeBoundary(source, Math.min(source.length, start + PAGE_STRIDE));
  }
  return { text: source.slice(start, end), start, end, index, count, anchor };
}
