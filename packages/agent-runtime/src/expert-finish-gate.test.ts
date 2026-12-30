import { describe, expect, it } from "vitest";
import type { ExpertBeforeTurnFinishContext, ExpertDeliveryCheck } from "@asterdesk/shared";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { usageToPi } from "./agent-messages.js";
import { ExpertFinishGate } from "./expert-finish-gate.js";
import { sameExpert, type SessionExpertPrompt } from "./session-expert.js";

const draft: AssistantMessage = { role: "assistant", api: "openai-completions", provider: "test", model: "fixture",
  timestamp: 1, usage: usageToPi(undefined), stopReason: "stop", content: [{ type: "text", text: "Draft" }] };
const verify: ExpertDeliveryCheck = { id: "verify", appliesTo: ["delivery"] };
const prompt: SessionExpertPrompt = { invocationId: "private", binding: { pluginId: "demo", expertId: "editor", boundVersion: "v1" },
  prompt: "Edit", checks: [verify] };
const confirmation = { action: "requestConfirmation", confirmation: { title: "Review", summary: "Proceed?",
  actions: [{ id: "next", label: "Proceed" }] } };
const accept = { action: "accept" };
const revise = { action: "revise", message: "More detail" };

function setup(decide: (context: ExpertBeforeTurnFinishContext) => unknown,
  reply: () => unknown = () => ({ confirmationId: "id", actionId: "next" }), checks = [verify]) {
  const contexts: ExpertBeforeTurnFinishContext[] = [];
  const confirmations: unknown[] = [];
  const gate = new ExpertFinishGate("session", {
    call: async <T,>(method: string, params?: unknown) => {
      if (method === "experts.confirmations.request") {
        confirmations.push(params);
        return reply() as T;
      }
      const { context } = params as { context: ExpertBeforeTurnFinishContext };
      contexts.push(context);
      return decide(context) as T;
    },
  }, { ...prompt, checks }, () => true);
  return { contexts, confirmations, evaluate: (text = "Draft") => gate.evaluate("turn", draft, text) };
}

describe("expert finish gate", () => {
  it("does not reuse a runtime across declaration changes", () => {
    expect(sameExpert(prompt, structuredClone(prompt))).toBe(true);
    expect(sameExpert(prompt, { ...prompt, checks: [{ ...verify, timeoutMs: 123 }] })).toBe(false);
    expect(sameExpert(prompt, { ...prompt, checks: undefined })).toBe(false);
  });

  it("deduplicates only accepted digests per check, including after intervening edits", async () => {
    const { evaluate, contexts } = setup(c => c.checkId === "style" && c.revisionCount < 2 ? revise : accept,
      undefined, [verify, { ...verify, id: "style" }]);
    expect((await evaluate("A")).action).toBe("revise");
    expect((await evaluate("B")).action).toBe("revise");
    expect((await evaluate("A")).action).toBe("accept");
    expect((await evaluate("A")).action).toBe("accept");
    expect(contexts.map(c => [c.checkId, c.candidate.assistantText])).toEqual([
      ["verify", "A"], ["style", "A"], ["verify", "B"], ["style", "B"], ["style", "A"],
    ]);
    expect(contexts[4].candidate.candidateDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("bounds history and pauses on every 256th revision, not on normal plugin revisions", async () => {
    let first = true;
    const { evaluate, confirmations, contexts } = setup(() => ({ ...revise, reason: "R".repeat(600), evidence: "E".repeat(600) }),
      () => {
        const actionId = first ? "continue" : "stop";
        first = false;
        return { confirmationId: "loop", actionId };
      });
    for (let i = 1; i < 512; i++) {
      expect((await evaluate()).action).toBe("revise");
      expect(confirmations.length).toBe(Math.floor(i / 256));
    }
    expect(await evaluate()).toMatchObject({ action: "blocked", error: { code: "EXPERT_CHECK_BLOCKED" } });
    expect(confirmations).toHaveLength(2);
    expect(confirmations[1]).toMatchObject({ checkId: "revision_loop_guard", turnId: "turn", invocationId: "private",
      candidateDigest: contexts[0].candidate.candidateDigest, confirmation: { actions: [{ id: "continue" }, { id: "stop" }] } });
    expect(contexts[511].revisionCount).toBe(511);
    expect(contexts[511].history).toHaveLength(32);
    expect(contexts[511].history[0]).toMatchObject({ attempt: 480, reason: "R".repeat(512), evidence: "E".repeat(512) });
    expect(contexts[0].history).toEqual([]);
  });

  it("stops after eight confirmation rounds rather than accepting an unresolved draft", async () => {
    const { evaluate, confirmations } = setup(() => confirmation);
    expect(await evaluate()).toMatchObject({ action: "blocked", error: { message: "Confirmation rounds exceeded limit" } });
    expect(confirmations).toHaveLength(8);
  });

  it.each([{ actionId: "other" }, { actionId: "next", note: "disallowed" }])(
    "rejects a malformed confirmation reply %j", async fields => {
      const { evaluate } = setup(() => confirmation, () => ({ confirmationId: "id", ...fields }));
      expect(await evaluate()).toMatchObject({ action: "blocked", error: { code: "EXPERT_CHECK_FAILED" } });
    });

  it("ignores optional execution and validation failures, not an explicit block", async () => {
    const optional = [{ ...verify, required: false }];
    for (const decide of [() => undefined, () => { throw new Error("timeout"); }]) {
      expect((await setup(decide, undefined, optional).evaluate()).action).toBe("accept");
    }
    expect(await setup(() => ({ action: "blocked", reason: "Missing data" }), undefined, optional).evaluate())
      .toMatchObject({ action: "blocked", error: { message: "Missing data" } });
  });
});
