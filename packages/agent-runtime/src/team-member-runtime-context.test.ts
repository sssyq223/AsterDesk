import { describe, expect, it } from "vitest";
import { parseTeamMemberRuntimeContext } from "./team-member-runtime-context.js";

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
    const summary = { ...valid, depth: 0, addressedSummary: true };
    expect(parseTeamMemberRuntimeContext(summary)).toEqual(summary);
  });

  it.each([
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
