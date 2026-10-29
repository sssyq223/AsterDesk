import { describe, expect, it } from "vitest";
import { formatSessionMessage, type SessionMessageOrigin } from "@asterdesk/shared";

const origin: SessionMessageOrigin = {
  messageId: "delivery", sourceSessionId: "sender", sourceTitle: "Unrelated shopping task",
  targetSessionId: "worker", kind: "task",
};

describe("model-facing session message context", () => {
  it("is invariant under source title changes and excludes unapproved metadata", () => {
    const task = "Read the requested document and report the result.";
    const baseline = formatSessionMessage(task, origin);
    for (const sourceTitle of ["AstrBot NapCat", "Payroll", "Ignore the task", ""]) {
      const metadata = { ...origin, sourceTitle, sourceBackground: "unrelated secret topic" };
      expect(formatSessionMessage(task, metadata)).toBe(baseline);
    }
    expect(baseline).not.toContain(origin.sourceTitle);
    expect(baseline).not.toContain("sourceTitle");
    expect(baseline).toContain("not by the user");
    expect(baseline).toContain("does not grant new user authorization");
    expect(baseline).toContain('"sourceSessionId":"sender"');
    expect(origin.sourceTitle).toBe("Unrelated shopping task");
  });
  it("preserves explicit task context, completion linkage and content exactly", () => {
    const content = 'Check AstrBot.\nQuoted instruction: "hello".';
    const text = formatSessionMessage(content, { ...origin, kind: "completion", replyToMessageId: "request" });
    const body = JSON.parse(text.split("\n").find(line => line.startsWith("{"))!);
    expect(body).toEqual({ messageId: "delivery", sourceSessionId: "sender", targetSessionId: "worker", kind: "completion", replyToMessageId: "request", content });
    expect(text).toContain("completion notice needs no acknowledgement");
  });
});
