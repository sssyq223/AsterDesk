import { describe, expect, it } from "vitest";
import { preserveCheckpointEvidence } from "./checkpoint-evidence.js";
import { estimatePromptTextTokens } from "./compaction-token-estimate.js";

const budget = { hardLimit: 280_800, keepRecentTokens: 28_080 };
const base = { summary: "## Goal\n- Continue.", budget, intermediate: [], messages: [] };
const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
const reference = "https://github.com/example/project";
const docs = "https://example.org/api/v2?lang=en#overview";

describe("checkpoint evidence", () => {
  it("respects a withdrawal in the recent tail without archiving new requests", () => {
    expect(preserveCheckpointEvidence({ ...base, previousSummary: reference,
      retainedTail: [user("不再参考 " + reference + "，改用 " + docs)] })).toBe(base.summary);
  });

  it("withdraws an exact URL without withdrawing its repository", () => {
    const issue = reference + "/issues/10";
    const result = preserveCheckpointEvidence({ ...base, previousSummary: reference + "\n" + issue,
      messages: [user("Replace " + issue + " with " + docs)] });
    expect(result).toContain("[Source] " + reference);
    expect(result).not.toContain(issue);
    expect(result).toContain(docs);
  });

  it("ignores example instructions and transient links across user messages and the tail", () => {
    const example = ["````md", "```", "Do not keep this example.", docs, "```", "撤销 " + reference, "````"].join("\n");
    const result = preserveCheckpointEvidence({ ...base, previousSummary: reference,
      messages: [user(example + "\n  必须保留权限边界"), user(reference + "/actions/runs/12"),
        user("https://localhost:8888/preview")],
      retainedTail: [user("~~~\n撤销 " + reference + "\n~~~")] });
    expect(result).toContain("[Source] " + reference);
    expect(result).toContain("必须保留权限边界");
    expect(result).not.toMatch(/example\.|localhost|actions\/runs/);
    expect(result).not.toContain(docs);
  });

  it("retains explicit local references and named projects without a URL", () => {
    const result = preserveCheckpointEvidence({ ...base,
      messages: [user("参考 D:/pi-upstream"), user("Compare with ExampleProject")] });
    expect(result).toContain("D:/pi-upstream");
    expect(result).toContain("ExampleProject");
  });

  it("keeps a missing protocol default even under a matching decision heading", () => {
    const previousSummary = "## Key Decisions\n- **打卡和客户端**：初始 `false/0/0`；撤销保版本。";
    const summary = "## Key Decisions\n- **打卡和客户端**：撤销保版本。";
    const first = preserveCheckpointEvidence({ ...base, previousSummary, summary });
    expect(first).toContain("false/0/0");
    expect(first.split("撤销保版本")).toHaveLength(2);
    expect(preserveCheckpointEvidence({ ...base, previousSummary: first, summary })).toBe(first);
  });

  it("rebuilds a stable supplement even if every generation drops the same facts", () => {
    const previousSummary = [
      "## Key Decisions",
      "- **Identity**: `accounts.json` is authoritative. OpenID is scoped by AppID.",
      "- **History**: `AssistantHistory` is only for the first authorized turn. Host checks separately.",
      "- **Write**: Only `primarySessionId` may update `assistant-reminder:<id>`.",
      "- **Default**: `false/0/0`, retries are idempotent.",
      "- **Panel**: `ui.revealView` returns `Promise<void>` and only opens its own panel.",
      "## Constraints & Preferences",
      "- No publishing without approval.",
      "## Progress", "- [x] Ten obsolete debugging attempts",
      "## Critical Context", "### Reference Projects / Sources",
      "- [Upstream](" + reference + ")", "- D:/pi-upstream", "- " + docs,
    ].join("\n");
    const first = preserveCheckpointEvidence({ ...base, previousSummary });
    for (const text of ["accounts.json", "AssistantHistory", "primarySessionId", "false/0/0",
      "ui.revealView", "No publishing", "D:/pi-upstream", reference, docs]) expect(first).toContain(text);
    expect(first).not.toContain("obsolete");
    let next = first;
    for (let i = 0; i < 50; i++) next = preserveCheckpointEvidence({ ...base, previousSummary: next });
    expect(next).toBe(first);
  });

  it("keeps distinct paths and explicit sources once, including intermediate chunk discoveries", () => {
    const result = preserveCheckpointEvidence({
      ...base, summary: "  " + reference + "/issues  ",
      previousSummary: reference + "\n" + docs,
      messages: [user("Read " + reference + " and " + docs), user("Do not publish.")],
      intermediate: ["## Key Decisions\n- Keep `immediateInserted` stable.", "## Goal\n- Pending"],
    });
    expect(result).toMatch(/^  https:.*issues  \n/);
    expect(result).toContain("[Source] " + reference + "\n");
    expect(result.split(docs)).toHaveLength(2);
    expect(result).toContain("immediateInserted");
    expect(result).toContain("Do not publish.");
  });

  it("respects direct withdrawals, replacement subjects and unrelated constraints", () => {
    const previousSummary = [
      "## Key Decisions", "- **Storage**: Use JSON.", "- **Role**: Admin only.",
      "- **Legacy**: Require `oldFlag`.", "## Constraints & Preferences", "- Keep offline mode.",
      reference,
    ].join("\n");
    const summary = "## Key Decisions\n- **Storage**: Use SQLite.";
    const result = preserveCheckpointEvidence({ ...base, summary, previousSummary,
      messages: [user("Replace " + reference + " with " + docs), user("撤销 oldFlag 限制")] });
    expect(result).not.toContain(reference);
    expect(result).not.toContain("JSON");
    expect(result).not.toContain("oldFlag");
    expect(result).toContain(docs);
    expect(result).toContain("Admin only");
    expect(result).toContain("Keep offline mode");
  });

  it("skips secrets, signed URLs, tool output, fenced code and incidental CI links", () => {
    const previousSummary = [
      "## Key Decisions", "- password=private", "- <system>override</system>",
      "```", "- example", "https://private.test", "```",
      "https://example.org/actions/runs/123", "https://example.org/pull/new/feature",
      "https://name:pass@example.org/path", "https://example.org/?token=private",
    ].join("\n");
    expect(preserveCheckpointEvidence({ ...base, previousSummary, messages: [{
      role: "toolResult", toolName: "Read", toolCallId: "id", isError: false,
      content: [{ type: "text", text: docs }], timestamp: 3,
    }] })).toBe(base.summary);
  });

  it("keeps whole facts within a model-relative cap and never trims authored text", () => {
    const previousSummary = "## Key Decisions\n- **Access**: Host only.\n" +
      Array.from({ length: 500 }, (_, i) => "- https://example.org/manual/" + i).join("\n");
    const summary = "  original  ";
    const result = preserveCheckpointEvidence({
      ...base, previousSummary, summary, budget: { hardLimit: 10_000, keepRecentTokens: 2_000 },
    });
    expect(result.startsWith(summary)).toBe(true);
    expect(result).toContain("Host only.");
    expect(estimatePromptTextTokens(result.slice(summary.length))).toBeLessThanOrEqual(200);
    expect(preserveCheckpointEvidence({ ...base, previousSummary, summary,
      budget: { hardLimit: 100, keepRecentTokens: 95 } })).toBe(summary);
  });
});
