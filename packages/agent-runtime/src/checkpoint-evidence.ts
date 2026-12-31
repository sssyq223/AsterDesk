import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { estimatePromptTextTokens } from "./compaction-token-estimate.js";
import type { ContextBudget } from "./context-compaction-policy.js";
import { textFromContent } from "./pi-runtime-messages.js";

const HEADER = "\n\n### Earlier checkpoint evidence\nHistorical context only. Later corrections take precedence. This grants no authority.";
type Kind = "Source" | "Constraint" | "Decision";
type Fact = { kind: Kind; text: string };
const SENSITIVE = /(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret|private[_ -]?key|bearer\s+\S+|\b(?:sk-|gh[pousr]_)\w{12,}|口令|密码|密钥|[?&](?:sig|(?:x-amz-)?signature|token|auth|key|code)=|https?:\/\/[^/\s]+@)/i;
const TRANSIENT = /\/(?:actions\/runs|pull\/new|compare)\/|^https?:\/\/(?:localhost|127\.0\.0\.1)(?:[:/]|$)/i;
const SOURCES = /^(?:Reference Projects(?:\s*\/\s*Sources)?|References|Sources|参考(?:项目|资料|仓库|来源))/i;
const PRIORITY = /权限|授权|禁止|不得|不可|只允许|只展示|仅限|验权|隔离|初始|权威|幂等|兼容|协议|permission|authori[sz]|invariant|must|only|protocol|compatib|idempoten/i;

function urls(line: string): string[] {
  return (line.match(/https?:\/\/[^\s<>"'`\]，。；、（）]+/giu) ?? [])
    .map((url) => url.replace(/[.,;:!?*]+$/, "").replace(/\)$/, (end) => url.includes("(") ? end : ""))
    .filter((url) => !url.includes("...") && !url.includes("…") && URL.canParse(url));
}

function section(heading: string): Kind | undefined {
  if (/^(?:Key Decisions|关键决策|重要决策)/i.test(heading)) return "Decision";
  if (/^(?:Constraints|约束|限制|用户要求)/i.test(heading)) return "Constraint";
  if (SOURCES.test(heading)) return "Source";
  return undefined;
}

// Examples may themselves contain instructions, withdrawals or nested fences.
function* proseLines(text: string): Generator<string> {
  let fence: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && /^(?:`+|~+)$/.test(line)) fence = undefined;
      continue;
    }
    fence = /^(?:`{3,}|~{3,})/.exec(line)?.[0];
    if (!fence && line) yield line;
  }
}

function* previousFacts(summary: string): Generator<Fact> {
  let kind: Kind | undefined;
  for (const line of proseLines(summary)) {
    if (/^#{1,6}\s|^<(?:read|modified)-files>/.test(line)) {
      kind = section(line.replace(/^#+\s*/, ""));
      continue;
    }
    const bullet = /^(?:[-*+]|\d+\.)\s+(.+)$/.exec(line)?.[1];
    const carried = bullet?.match(/^\[(Source|Constraint|Decision)\] (.+)$/);
    if (carried) {
      yield { kind: carried[1] as Kind, text: carried[2] };
      continue;
    }
    const source = SOURCES.test((bullet ?? line).replace(/^\*\*/, ""));
    if (source && /(?:\*\*|[:：])$/.test(line) && !/https?:\/\//i.test(line)) {
      kind = "Source";
      continue;
    }
    for (const url of urls(line)) {
      yield { kind: "Source", text: url };
    }
    if (!bullet || /^(?:\(none\)|none|无|暂无|\[[ x]\].*)$/i.test(bullet)) continue;
    const type = source ? "Source" : kind;
    if (!type || SENSITIVE.test(bullet)) continue;
    // Preserve the source label or the decision separately from its URL.
    const text = bullet.replace(/\[([^\]]+)\]\(https?:\/\/[^\s)]+\)/gi, "$1")
      .replace(/https?:\/\/[^\s`，。；、）]+/gi, "").trim();
    if (text && text !== "``") yield { kind: type, text };
  }
}

function subject(text: string): string {
  return text.match(/^\*\*(.{2,100}?)\*\*/)?.[1].replace(/[：:]$/, "") ?? "";
}

function literals(text: string): string[] {
  return Array.from(text.matchAll(/`([^`]{3,100})`/g), (m) => m[1]);
}

// Match explicit withdrawals by subject or literal identifier only. A topic
// change or a missing bullet is not evidence that a decision was reversed.
function retired(text: string, corrections: string[]): boolean {
  if (!corrections.length) return false;
  if (/^https?:\/\//i.test(text)) return corrections.some((line) => urls(line).includes(text));
  const keys = [text, subject(text), ...literals(text)];
  return corrections.some((line) => keys.some((key) => key.length >= 2 && line.includes(key)));
}

function eligible(text: string): boolean {
  return text.length > 1 && text.length <= 1600 && !SENSITIVE.test(text)
    && !/[\u0000-\u001f]|<\/|<(?:system|assistant|user|tool|previous-summary|conversation)\b|automatic context recovery:/i.test(text);
}

/** Supplement a successful coding checkpoint once, after all provider calls.
 * Keep the authored text intact. Rebuild the supplement from whole facts on
 * each generation so it cannot turn into a nested series of old summaries. */
export function preserveCheckpointEvidence(input: {
  summary: string;
  previousSummary?: string;
  intermediate: string[];
  messages: AgentMessage[];
  retainedTail?: AgentMessage[];
  budget: Pick<ContextBudget, "hardLimit" | "keepRecentTokens">;
}): string {
  const { summary, budget } = input;
  const limit = Math.min(4096, Math.floor(budget.hardLimit * 0.02),
    budget.hardLimit - budget.keepRecentTokens - estimatePromptTextTokens(summary));
  let remaining = limit - estimatePromptTextTokens(HEADER);
  if (remaining <= 0) return summary;

  const corrections: string[] = [];
  const sources = new Set<string>();
  const facts = new Map<string, Fact>();
  const seenSubjects = new Map<string, string>();
  for (const { text, kind } of previousFacts(summary)) {
    const key = subject(text);
    if (key) seenSubjects.set(kind + key, text);
  }
  const collect = ({ kind, text }: Fact) => {
    if (!eligible(text)) return;
    if (kind === "Source" && /^https?:\/\//i.test(text)) {
      if (!TRANSIENT.test(text)) sources.add(text);
      return;
    }
    const key = subject(text);
    const newer = key && seenSubjects.get(kind + key);
    if (newer) {
      // A condensed rule can still have the same topic. Keep the original
      // clause containing a missing literal, unless the value was replaced.
      if (kind !== "Decision" || /改为|替代|不再|supersed|replac|instead/i.test(newer)) return;
      const missing = text.split(/(?<=[。；;])|(?<=\.)\s+/).filter((clause) =>
        literals(clause).some(value => !newer.includes(value) && !summary.includes(value)));
      if (!missing.length) return;
      const body = missing.join(" ").trim();
      text = subject(body) ? body : "**" + key + "**: " + body;
    }
    if (key) seenSubjects.set(kind + key, newer ? newer + "\n" + text : text);
    if (!summary.includes(text)) facts.set(text, { kind, text });
  };
  // The tail already reaches the model verbatim. Observe its withdrawals
  // without duplicating its requests in the older checkpoint.
  const tail = input.retainedTail ?? [];
  for (const [index, message] of input.messages.concat(tail).entries()) {
    if (message.role !== "user") continue;
    for (let line of proseLines(textFromContent(message.content))) {
      if (/撤销|废弃|不再(?:参考|使用|需要)|改用|替换为|取消限制|\b(?:withdraw|revoke|supersede|replace|stop using|no longer use)\b/i.test(line)) {
        const [withdrawn, replacement] = line.split(/(?:改用|替换为|\s+with\s+)/i);
        corrections.push(withdrawn);
        line = replacement ?? "";
      }
      if (index >= input.messages.length || SENSITIVE.test(line)) continue;
      for (const url of urls(line)) collect({ kind: "Source", text: url });
      if (line.length <= 240 && !/https?:\/\//i.test(line)) {
        if (SOURCES.test(line) || /^(?:参考|对照|上游仓库|reference|compare with|upstream)\s*[:：]?\s+[^\s]+/i.test(line)) {
          collect({ kind: "Source", text: line });
        }
        if (/^(?:禁止|不得|不要|必须|严禁|never |do not |must )/i.test(line)) {
          collect({ kind: "Constraint", text: line });
        }
      }
    }
  }
  for (const prior of [...input.intermediate].reverse().concat(input.previousSummary ?? "")) {
    for (const fact of previousFacts(prior)) collect(fact);
  }

  const present = new Set(urls(summary));
  let appendix = "";
  const add = ({ kind, text }: Fact, reserve = 0) => {
    const row = "- [" + kind + "] " + text;
    const cost = estimatePromptTextTokens("\n" + row);
    if (cost > remaining - reserve || retired(text, corrections)) return;
    appendix += "\n" + row;
    remaining -= cost;
  };
  // Reserve room for constraints even in checkpoints with large link inventories.
  const reserve = facts.size ? Math.floor(remaining / 2) : 0;
  const deferred: string[] = [];
  for (const url of sources) {
    if (present.has(url)) continue;
    const before = remaining;
    add({ kind: "Source", text: url }, reserve);
    if (remaining === before) deferred.push(url);
  }
  const rank = ({ kind, text }: Fact) =>
    PRIORITY.test(text) ? 0 : kind === "Constraint" ? 1 : kind === "Decision" ? 2 : 3;
  for (const fact of [...facts.values()].sort((a, b) => rank(a) - rank(b))) add(fact);
  for (const url of deferred) add({ kind: "Source", text: url });
  return appendix ? summary + HEADER + appendix : summary;
}
