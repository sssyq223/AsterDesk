import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { convertToLlm as upstreamMessages, findCutPoint as upstreamCut } from "@earendil-works/pi-coding-agent";
import { usageToPi } from "./agent-messages.js";
import { findCutPoint, prepareCompaction } from "./pi-runtime-compaction-plan.js";
import { estimateTokens } from "./pi-runtime-estimates.js";
import {
  convertToLlm,
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
  textFromContent,
} from "./pi-runtime-messages.js";
import type { Entry, MessageEntry } from "./pi-runtime-types.js";

const user = (content: string): AgentMessage => ({ role: "user", content, timestamp: 1 });
const call: AgentMessage = {
  role: "assistant", provider: "fixture", model: "test", api: "openai-completions",
  content: [{ type: "toolCall", id: "read", name: "Read", arguments: { path: "proof.md" } }],
  usage: usageToPi(undefined), stopReason: "toolUse", timestamp: 2,
};
const result: AgentMessage = {
  role: "toolResult", toolCallId: "read", toolName: "Read", isError: false,
  content: [{ type: "text", text: "evidence".repeat(1000) }], timestamp: 3,
};
const shell = {
  role: "bashExecution", command: "echo hello", output: "hello", exitCode: 0,
  cancelled: false, truncated: true, timestamp: 4,
} as const;
const custom = { role: "custom", customType: "note", content: "hint", display: true, timestamp: 5 } as const;
function rows(...messages: AgentMessage[]): MessageEntry[] {
  return messages.map((message, seq) => ({
    type: "message", id: String(seq), parentId: seq ? String(seq - 1) : null,
    seq, timestamp: message.timestamp, message,
  }));
}

describe("desktop projection against Pi 1.10", () => {
  it("uses upstream conversion including truncated shell output without a saved path", () => {
    const failedSave = { ...shell, fullOutputError: "disk full" };
    const messages = [user("q"), call, result, custom, createBranchSummaryMessage("branch", null, 2),
      createCompactionSummaryMessage("old", 100, 3), shell, failedSave, { ...shell, excludeFromContext: true }];
    const original = structuredClone(messages);
    expect(convertToLlm(messages)).toEqual(upstreamMessages(messages));
    expect(JSON.stringify(convertToLlm(messages))).toContain("disk full");
    expect(messages).toEqual(original);
  });

  it("preserves active task priority, legacy timestamps and tolerant text extraction", () => {
    const active = createCompactionSummaryMessage("unfinished", 100, "2026-01-01T00:00:00Z", true);
    const request = convertToLlm([{ ...shell, excludeFromContext: true }, active, user("new")]);
    expect(request).toHaveLength(2);
    expect(request[0]).toMatchObject({ role: "user", timestamp: Date.UTC(2026, 0, 1) });
    expect(JSON.stringify(request[0])).toContain("do not restart completed work");
    expect(request[1]).toEqual(user("new"));
    expect(textFromContent([null, { type: "text", text: "known" }, { type: "future" }])).toBe("known");
  });

  it("does not charge excluded shell output to the retained window", () => {
    expect(estimateTokens({ ...shell, excludeFromContext: true })).toBe(0);
    expect(estimateTokens(shell)).toBeGreaterThan(0);
  });

  it("keeps the owning call when a trailing result alone exceeds the budget", () => {
    const entries = rows(user("old"), user("current"), call, result);
    const upstream = entries.map(entry => ({ ...entry, timestamp: new Date(entry.timestamp).toISOString() }));
    expect(findCutPoint(entries, 0, entries.length, 50)).toEqual(upstreamCut(upstream, 0, entries.length, 50));
    const prepared = prepareCompaction(entries, { enabled: true, keepRecentTokens: 50, reserveTokens: 10 });
    if (!prepared.ok || !prepared.value) throw Error("Missing preparation");
    expect(prepared.value.messagesToSummarize).toEqual([user("old")]);
    expect(prepared.value.turnPrefixMessages).toEqual([user("current")]);
    expect(prepared.value.retainedTail).toEqual([call, result]);
  });

  it("keeps a call across intervening desktop guidance before an oversized result", () => {
    const entries = rows(user("old"), user("current"), call, custom, result);
    const prepared = prepareCompaction(entries, { enabled: true, keepRecentTokens: 50, reserveTokens: 10 });
    if (!prepared.ok || !prepared.value) throw Error("Missing preparation");
    expect(prepared.value.retainedTail).toEqual([call, custom, result]);
  });

  it("attaches opaque metadata to the next turn without splitting the previous one", () => {
    const [previous, next] = rows(user("old"), user("new"));
    const metadata: Entry = { type: "custom", customType: "tag", id: "tag", parentId: "0", seq: 1, timestamp: 1 };
    expect(findCutPoint([previous, metadata, next], 0, 3, 1)).toEqual({
      firstKeptEntryIndex: 1, turnStartIndex: -1, isSplitTurn: false,
    });
  });

  it("does not pull unrelated pairs into an orphaned historical result", () => {
    const orphan = { ...result, toolCallId: "missing" };
    const entries = rows(user("old"), call, result, user("new"), orphan);
    expect(findCutPoint(entries, 0, entries.length, 1).firstKeptEntryIndex).toBe(3);
  });

  it("counts branch summaries and stops the metadata walk at a visible branch", () => {
    const branch: Entry = { type: "branch_summary", id: "b", parentId: "0", seq: 1,
      timestamp: 1, fromId: "0", summary: "facts".repeat(100) };
    const entries = [rows(user("old"))[0]!, branch, rows(user("new"))[0]!];
    expect(findCutPoint(entries, 0, 3, 10)).toEqual({ firstKeptEntryIndex: 1, turnStartIndex: -1, isSplitTurn: false });
    expect(findCutPoint(entries, 0, 3, 1).firstKeptEntryIndex).toBe(2);
  });

  it("keeps desktop guidance attached to the user that owns the active task", () => {
    const entries = rows(user("goal"), custom, call);
    expect(findCutPoint(entries, 0, 3, 1)).toEqual({ firstKeptEntryIndex: 2, turnStartIndex: 0, isSplitTurn: true });
  });
});
