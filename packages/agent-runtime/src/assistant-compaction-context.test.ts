import type { RuntimeHost } from "./host-client.js";
import { describe, expect, it, vi } from "vitest";
import {
  formatAssistantCompactionContext,
  loadAssistantCompactionContext,
} from "./assistant-compaction-context.js";

describe("assistant compaction context", () => {
  it("formats project memory, worker pulse and recent memory as bounded data", () => {
    const context = formatAssistantCompactionContext({
      projectPath: "D:/workspace/demo",
      projectMemory: "Keep the API stable.",
      projectPulse: { memories: [{ title: "Worker handoff", status: "waiting" }] },
      recentMemory: { days: [{ date: "2026-12-20", projects: [{ project: "demo" }] }] },
    });

    expect(context).toContain("Keep the API stable.");
    expect(context).toContain("Worker handoff");
    expect(context).toContain("2026-12-20");
    expect(context).toContain("recentMemory");
    expect(context).not.toContain("scheduled");
    expect(context?.length).toBeLessThanOrEqual(24_000);
  });

  it("allows a pathless assistant to load recent memory without scheduled RPCs", async () => {
    const host: RuntimeHost = {
      call: vi.fn(async (method: string) => {
        if (method === "memory.assistantRecent") return { days: [{ date: "2026-12-20" }] };
        throw new Error(`unexpected method: ${method}`);
      }) as RuntimeHost["call"],
    };

    const context = await loadAssistantCompactionContext(host, "assistant", undefined);

    expect(context).toContain("2026-12-20");
    expect(context).toContain("recentMemory");
    expect(host.call).toHaveBeenCalledTimes(1);
    expect(host.call).toHaveBeenCalledWith("memory.assistantRecent", { sessionId: "assistant", days: 7, limit: 30 }, 3_000);
  });

  it("keeps successful sources when the project pulse read fails", async () => {
    const host: RuntimeHost = {
      call: vi.fn(async (method: string) => {
        if (method === "memory.assistantProjectPulse") throw new Error("grant unavailable");
        return { days: [{ date: "2026-12-20", projects: [{ project: "demo" }] }] };
      }) as RuntimeHost["call"],
    };

    const context = await loadAssistantCompactionContext(host, "assistant", "D:/workspace/demo");

    expect(context).toContain("2026-12-20");
    expect(context).not.toContain("projectPulse");
    expect(host.call).toHaveBeenCalledTimes(2);
  });

  it("bounds serialized recent memory output", () => {
    const context = formatAssistantCompactionContext({
      recentMemory: { preview: "x".repeat(40_000) },
    });

    expect(context?.length).toBeLessThanOrEqual(24_000);
  });

  it("returns no context when every optional source fails", async () => {
    const host: RuntimeHost = {
      call: vi.fn(async () => { throw new Error("unavailable"); }) as RuntimeHost["call"],
    };

    await expect(loadAssistantCompactionContext(host, "assistant", undefined))
      .resolves.toBeUndefined();
  });
});
