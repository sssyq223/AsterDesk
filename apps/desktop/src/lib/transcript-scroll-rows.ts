export type ScrollDiagnosticRow = {
  id: number;
  kind: "user" | "assistant" | "tool" | "system" | "other";
  change: "added" | "removed" | "changed" | "unchanged";
  index: number;
  beforeIndex?: number;
  top?: number;
  height?: number;
  beforeTop?: number;
  beforeHeight?: number;
  blocks?: number;
  parts?: number;
  expanded?: number;
  collapsed?: number;
  text?: number;
  thinking?: number;
  tools?: number;
};
export type ScrollDiagnosticRowDiff = {
  phase: "detail-before" | "detail-after" | "layout";
  /** Sequence of the first chunk of the previous snapshot; zero means no baseline. */
  baseline: number;
  total: number;
  omitted: number;
  rows: ScrollDiagnosticRow[];
};

type Row = Omit<ScrollDiagnosticRow, "change" | "beforeIndex" | "beforeTop" | "beforeHeight">;
export const TRANSCRIPT_ROW_LIMIT = 2000;
export const TRANSCRIPT_ROW_ID_LIMIT = 4096;
export const TRANSCRIPT_ROW_CHUNK = 40;
// Fixed application-owned selectors only. Assistant turn containers have no message ID.
const ROW_SELECTOR = "[data-message-id], .message-row, .transcript-compaction-row";
const COUNTS = {
  blocks: ".prose-chat > *, .message-attachments, .message-error, .tool-row",
  parts: ".assistant-turn-fragment, .turn-process-step, .tool-row",
  expanded: '[aria-expanded="true"], details[open]',
  collapsed: '[aria-expanded="false"], details:not([open])',
  text: ".prose-chat:not(.thinking-prose)",
  thinking: ".thinking-prose, .tool-row.thinking, .thinking-preview-markdown",
  tools: ".tool-row:not(.thinking)",
} as const;
type Counts = Record<keyof typeof COUNTS, number>;
function structure(node: HTMLElement): Counts {
  const counts: Counts = { blocks: 0, parts: 0, expanded: 0, collapsed: 0, text: 0, thinking: 0, tools: 0 };
  for (const name of Object.keys(COUNTS) as (keyof Counts)[]) {
    const selector = COUNTS[name];
    counts[name] = node.querySelectorAll(selector).length + Number(node.matches(selector));
  }
  return counts;
}
let rowSerial = 0;

function kind(node: HTMLElement): Row["kind"] {
  if (node.matches(".tool-row")) return "tool";
  const role = node.closest("[data-row-role]")?.getAttribute("data-row-role");
  if (role === "user" || role === "assistant" || role === "tool" || role === "system") return role;
  if (node.matches(".message-row.user")) return "user";
  if (node.matches(".message-row.system")) return "system";
  return "other";
}

/** Pane-owned, bounded anonymous identities and snapshots; never reads text or arbitrary attributes. */
export function createTranscriptScrollRows() {
  const identities = new Map<string, number>();
  let anonymous = new WeakMap<HTMLElement, number>();
  let previous = new Map<number, Row>();
  let baseline = 0;
  let previousOmitted = 0;
  let previousTotal = 0;
  const keyOf = (node: HTMLElement) => {
    // Separate aggregate containers from their nested messages, even with the same anchor ID.
    const message = node.getAttribute("data-message-id");
    const value = message ?? node.getAttribute("data-minimap-id") ?? node.getAttribute("data-compaction-id");
    return value && value.length <= 512 ? (message === null ? "container:" : "message:") + value : null;
  };
  return {
    reset() {
      identities.clear(); anonymous = new WeakMap(); previous.clear(); baseline = 0;
      previousOmitted = 0; previousTotal = 0;
    },
    capture(content: HTMLElement, phase: ScrollDiagnosticRowDiff["phase"],
      emit: (diff: ScrollDiagnosticRowDiff) => number | undefined) {
      const nodes = content.querySelectorAll<HTMLElement>(ROW_SELECTOR);
      const total = Math.min(100000, nodes.length);
      const origin = content.getBoundingClientRect().top;
      type Candidate = { node: HTMLElement; key: string | null; id?: number; index: number;
        top: number; height: number; priority: number; magnitude: number; counts?: Counts };
      const present = new Set<number>();
      const occurrences = new Map<string, number>();
      let candidates: Candidate[] = [];
      const rank = (a: Candidate, b: Candidate) => b.priority - a.priority || b.magnitude - a.magnitude || a.index - b.index;
      const stride = Math.max(1, Math.ceil(nodes.length / (TRANSCRIPT_ROW_LIMIT / 2)));
      for (let index = 0; index < nodes.length; index++) {
        const node = nodes[index];
        const rawKey = keyOf(node);
        let key: string | null = null;
        if (rawKey !== null && (occurrences.has(rawKey) || occurrences.size < TRANSCRIPT_ROW_ID_LIMIT)) {
          const occurrence = occurrences.get(rawKey) ?? 0;
          occurrences.set(rawKey, occurrence + 1);
          // A task-progress history copy and its message can share an ID in the same pane.
          key = rawKey + ":" + occurrence;
        }
        const id = key === null ? anonymous.get(node) : identities.get(key);
        const old = id === undefined ? undefined : previous.get(id);
        if (old) present.add(old.id);
        const rect = node.getBoundingClientRect();
        const top = rect.top - origin;
        const height = rect.height;
        if (!Number.isFinite(top) || !Number.isFinite(height) || height < 0) continue;
        const delta = old ? Math.abs(height - (old.height ?? 0)) : height;
        const counts = old ? structure(node) : undefined;
        const structuralChange = old && counts && (Object.keys(counts) as (keyof Counts)[])
          .some(name => counts[name] !== old[name]);
        // Inspect every row, not just the prefix: prioritize actual height changes, then
        // distributed coverage and large additions. The snapshot itself remains bounded.
        candidates.push({ node, key, id, index, top, height,
          priority: old && (delta > 0 || structuralChange) ? 3 : index % stride === 0 ? 2 : 1, magnitude: delta > 0 && old ? delta : height, counts });
        if (candidates.length >= TRANSCRIPT_ROW_LIMIT * 2) {
          candidates.sort(rank); candidates.length = TRANSCRIPT_ROW_LIMIT;
        }
      }
      candidates.sort(rank);
      candidates.length = Math.min(candidates.length, TRANSCRIPT_ROW_LIMIT);
      candidates.sort((a, b) => a.index - b.index);
      const current = new Map<number, Row>();
      for (const candidate of candidates) {
        const { node, key, index, top, height } = candidate;
        let id = candidate.id;
        if (id === undefined) id = ++rowSerial;
        if (key === null) anonymous.set(node, id);
        else { identities.delete(key); identities.set(key, id); }
        const row: Row = { id, kind: kind(node), index, top, height, ...(candidate.counts ?? structure(node)) };
        current.set(id, row);
      }
      while (identities.size > TRANSCRIPT_ROW_ID_LIMIT) identities.delete(identities.keys().next().value ?? "");
      const omitted = nodes.length - current.size;
      const changes: ScrollDiagnosticRow[] = [];
      for (const row of current.values()) {
        const old = previous.get(row.id);
        if (!old) changes.push({ ...row, change: "added" });
        else if ((Object.keys(row) as (keyof Row)[]).some(key => row[key] !== old[key])) {
          changes.push({ ...row, change: "changed", beforeIndex: old.index, beforeTop: old.top, beforeHeight: old.height });
        }
      }
      for (const old of previous.values()) {
        if (!present.has(old.id)) changes.push({ id: old.id, kind: old.kind, index: old.index,
          change: "removed", beforeIndex: old.index, beforeTop: old.top, beforeHeight: old.height });
      }
      const changed = changes.length > 0 || omitted !== previousOmitted || total !== previousTotal;
      if (!changed && phase === "layout" && baseline !== 0) return false;
      let firstSequence: number | undefined;
      for (let index = 0; index < Math.max(1, changes.length); index += TRANSCRIPT_ROW_CHUNK) {
        const sequence = emit({ phase, baseline, total, omitted, rows: changes.slice(index, index + TRANSCRIPT_ROW_CHUNK) });
        firstSequence ??= sequence;
      }
      // An empty detail marker does not replace a still-useful DOM baseline.
      if (firstSequence !== undefined && (changed || baseline === 0)) {
        baseline = firstSequence; previous = current; previousOmitted = omitted; previousTotal = total;
      }
      return changed;
    },
  };
}
