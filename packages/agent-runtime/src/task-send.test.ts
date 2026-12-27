import { describe, expect, it, vi } from "vitest";
import { createTaskSendTool } from "./task-send.js";

describe("TaskSend", () => {
  it("routes one bounded message and acknowledges queueing without echoing the message", async () => {
    const send = vi.fn(() => true);
    const tool = createTaskSendTool(send);
    expect(tool.name).toBe("TaskSend");
    expect(tool.parameters).toMatchObject({
      additionalProperties: false,
      properties: { message: { minLength: 1, maxLength: 4_000 } },
    });
    const message = "x".repeat(4_000);
    const result = await tool.execute("send", { delegationId: " d1 ", message });
    expect(send.mock.calls).toEqual([["d1", message]]);
    expect(result.details).toEqual({ delegationId: "d1", queued: true });
    expect(JSON.stringify(result)).not.toContain(message);
    expect(result.content).toEqual([{ type: "text", text: expect.stringContaining("delivery is not confirmed") }]);
  });

  it("rejects cancelled and malformed calls before routing", async () => {
    const send = vi.fn(() => true);
    const tool = createTaskSendTool(send);
    const args = { delegationId: "d1", message: "clarification" };
    await expect(tool.execute("send", args, AbortSignal.abort())).rejects.toThrow("cancelled");
    for (const invalid of [{}, { delegationId: 3 }, { ...args, delegationId: " " }, { ...args, delegationId: "x".repeat(129) },
      { ...args, message: 1 }, { ...args, message: " \n " }, { ...args, message: "x".repeat(4_001) }]) {
      await expect(tool.execute("send", invalid)).rejects.toThrow("TaskSend requires");
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("reports a refused enqueue as a tool error, never a receipt", async () => {
    const tool = createTaskSendTool(() => false);
    await expect(tool.execute("send", { delegationId: "closed", message: "context" })).rejects.toThrow("No matching running Task");
  });
});
