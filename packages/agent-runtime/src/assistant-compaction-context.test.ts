import type { RuntimeHost } from "./host-client.js";
import { describe, expect, it, vi } from "vitest";
import {
  formatAssistantCompactionContext,
  loadAssistantCompactionContext,
} from "./assistant-compaction-context.js";

describe("assistant compaction context", () => {
  it("formats project memory, worker pulse, recent activity and dispatch state as bounded data", () => {
    const context = formatAssistantCompactionContext({
      projectPath: "D:/workspace/demo",
      projectMemory: "Keep the API stable.",
      projectPulse: { memories: [{ title: "Worker handoff", status: "waiting" }] },
      recentActivity: { days: [{ date: "2026-12-20", projects: [{ project: "demo" }] }] },
      scheduledTasks: { tasks: [{ title: "Run checks", enabled: true }] },
      scheduledRuns: { runs: [{ status: "completed" }] },
    });

    expect(context).toContain("Keep the API stable.");
    expect(context).toContain("Worker handoff");
    expect(context).toContain("2026-12-20");
    expect(context).toContain("Run checks");
    expect(context).toContain("completed");
    expect(context?.length).toBeLessThanOrEqual(24_000);
  });

  it("keeps successful sources when another Host read fails", async () => {
    const host: RuntimeHost = {
      call: vi.fn(async (method: string) => {
        if (method === "memory.assistantProjectPulse") throw new Error("grant unavailable");
        if (method === "memory.assistantRecentActivity") return { days: [{ date: "2026-12-20" }] };
        if (method === "scheduled.list") return { tasks: [{ title: "Recent dispatch" }] };
        return { runs: [{ status: "running" }] };
      }) as RuntimeHost["call"],
    };

    const context = await loadAssistantCompactionContext(host, "assistant", "D:/workspace/demo");

    expect(context).toContain("Recent dispatch");
    expect(context).toContain("2026-12-20");
    expect(context).toContain("running");
    expect(context).not.toContain("projectPulse");
    expect(host.call).toHaveBeenCalledTimes(4);
  });

  it("returns no context when every optional source fails", async () => {
    const host: RuntimeHost = {
      call: vi.fn(async () => { throw new Error("unavailable"); }) as RuntimeHost["call"],
    };

    await expect(loadAssistantCompactionContext(host, "assistant", "D:/workspace/demo"))
      .resolves.toBeUndefined();
  });
});
