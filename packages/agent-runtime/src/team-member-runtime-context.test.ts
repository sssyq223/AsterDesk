import { describe, expect, it } from "vitest";
import { isAddressedReview, parseTeamMemberRuntimeContext } from "./team-member-runtime-context.js";

const valid = {
  teamId: "team-1", memberId: "member-1", name: "Analyst", role: "Compare options",
  instructions: "Review tradeoffs", depth: 1,
  members: [{ id: "leader-1", name: "Leader", role: "Lead discussion", depth: 0 }],
  discussion: "[You] Compare the alternatives.",
};

describe("team member runtime context boundary", () => {
  it("accepts bounded Host-projected role data and omits absent context", () => {
    expect(parseTeamMemberRuntimeContext(undefined)).toBeUndefined();
    expect(parseTeamMemberRuntimeContext(valid)).toEqual(valid);
    const review = { ...valid, addressedReview: true, responseCharacterLimit: 120 };
    expect(parseTeamMemberRuntimeContext(review)).toEqual(review);
    const summary = { ...valid, depth: 0, addressedSummary: true };
    expect(parseTeamMemberRuntimeContext(summary)).toEqual(summary);
  });

  it("accepts exact tracked task identity without enabling summary history omission",()=>{
    const taskExecution={runId:"run",executionId:"execution",taskId:"J",planVersion:2};
    expect(parseTeamMemberRuntimeContext({...valid,taskExecution})).toEqual({...valid,taskExecution});
    for(const invalid of [{...taskExecution,planVersion:0},{...taskExecution,executionId:""},{...taskExecution,extra:true},null]) {
      expect(()=>parseTeamMemberRuntimeContext({...valid,taskExecution:invalid})).toThrow();
    }
    expect(()=>parseTeamMemberRuntimeContext({...valid,taskExecution,addressedReview:true})).toThrow();
  });

  it("requires matching delivery provenance before omitting private history", () => {
    const review = { ...valid, addressedReview: true as const };
    const origin = {
      kind: "message" as const, sourceSessionId: valid.teamId, targetSessionId: "reviewer",
      messageId: "request", sourceTitle: "Leader",
    };
    expect(isAddressedReview(review, origin, "reviewer")).toBe(true);
    expect(isAddressedReview(valid, origin, "reviewer")).toBe(false);
    expect(isAddressedReview(review, undefined, "reviewer")).toBe(false);
    for (const change of [
      { kind: "task" as const }, { kind: "completion" as const }, { sourceSessionId: "peer" },
      { targetSessionId: "other" }, { messageId: "" }, { replyToMessageId: "earlier" },
    ]) {
      expect(isAddressedReview(review, { ...origin, ...change }, "reviewer")).toBe(false);
    }
  });

  it.each([
    { ...valid, responseCharacterLimit: 120 },
    { ...valid, addressedReview: true, responseCharacterLimit: -1 },
    { ...valid, addressedReview: true, responseCharacterLimit: 1.5 },
    { ...valid, addressedReview: true, responseCharacterLimit: "120" },
    { ...valid, addressedReview: "true" },
    { ...valid, addressedReview: true, depth: 0 },
    { ...valid, addressedReview: true, discussion: "" },
    { ...valid, addressedSummary: true },
    { ...valid, depth: 0, addressedSummary: "true" },
    { ...valid, depth: 0, addressedSummary: true, discussion: "" },
    null,
    [],
    { ...valid, depth: "1" },
    { ...valid, depth: 5 },
    { ...valid, instructions: "x".repeat(12_001) },
    { ...valid, discussion: "x".repeat(12_001) },
    { ...valid, members: [{ id: "m", name: "A", role: "B", depth: 1, extra: true }] },
    { ...valid, members: Array.from({ length: 33 }, (_, index) => ({ id: "m-" + index, name: "A", role: "B", depth: 1 })) },
    { ...valid, unexpected: true },
  ])(
    "rejects malformed or oversized role data %#", (value) => {
      expect(() => parseTeamMemberRuntimeContext(value)).toThrow(expect.objectContaining({ errorCode: "INVALID_ARGUMENT" }));
    },
  );
});
