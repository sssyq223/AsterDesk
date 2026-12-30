import { describe, expect, it } from "vitest";
import { RACP_OPERATIONS, RACP_SCHEMAS } from "@asterdesk/shared";
import { Value } from "typebox/value";
import { OWNER_TOKEN, VIEWER_TOKEN, harness } from "./test-harness.js";

const input = { path: "/workspace", ref: "docs/guide.md", operation: "preview", scope: ["docs/**"] };

describe("plugin workspace reads", () => {
  it("advertises availability, routes owner reads without mutation context, and denies viewers", async () => {
    const requests: unknown[] = [];
    const h = await harness({ operations: { workspacePluginFiles: { async read(request) {
      requests.push(request);
      return { kind: "text", content: "guide", size: 5, mtimeMs: 123 };
    } } } });
    const { client: owner } = await h.connect(OWNER_TOKEN);
    const { client: viewer } = await h.connect(VIEWER_TOKEN);
    try {
      expect(owner.initialized?.capabilities.workspacePluginFiles).toBe(true);
      expect(await owner.request("workspace/pluginFiles", input)).toEqual({ kind: "text", content: "guide", size: 5, mtimeMs: 123 });
      expect(requests).toEqual([input]);
      await expect(viewer.request("workspace/pluginFiles", input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(requests).toHaveLength(1);
      expect(RACP_OPERATIONS["workspace/pluginFiles"]).toEqual({ role: "owner", profile: "remote-host", mutation: false });
    } finally { await owner.close(); await viewer.close(); }
  });

  it("keeps older Hosts compatible and reports unavailable capability", async () => {
    const h = await harness();
    const { client } = await h.connect(OWNER_TOKEN);
    try {
      expect(client.initialized?.capabilities.workspacePluginFiles).toBe(false);
      await expect(client.request("workspace/pluginFiles", input)).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    } finally { await client.close(); }
  });

  it("validates exact request and result contracts", async () => {
    let reads = 0;
    const h = await harness({ operations: { workspacePluginFiles: { async read() {
      reads += 1;
      return { kind: "list", entries: [] };
    } } } });
    const { client } = await h.connect(OWNER_TOKEN);
    try {
      for (const invalid of [
        { ...input, operation: "write" }, { ...input, scope: "**" },
        { ...input, scope: [1] }, { ...input, path: "" },
        { ...input, ref: undefined }, { ...input, unexpected: true },
      ]) await expect(client.request("workspace/pluginFiles", invalid)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(reads).toBe(0);
      expect(Value.Check(RACP_SCHEMAS.WorkspacePluginFilesRequest, input)).toBe(true);
      for (const result of [
        { kind: "list", entries: [{ name: "guide.md", path: "docs/guide.md", isDirectory: false, size: 5, mtimeMs: 123 }] },
        { kind: "text", content: "guide", size: 5, mtimeMs: 123 },
        { kind: "image", dataUrl: "data:image/png;base64,aA==", size: 1, mtimeMs: 123 },
        { kind: "binary", size: 1, mtimeMs: 123 }, { kind: "tooLarge", size: 1, mtimeMs: 123 },
      ]) expect(Value.Check(RACP_SCHEMAS.WorkspacePluginFilesResult, result)).toBe(true);
      expect(Value.Check(RACP_SCHEMAS.WorkspacePluginFilesResult, { kind: "text", content: "guide" })).toBe(false);
      expect(Value.Check(RACP_SCHEMAS.WorkspacePluginFilesResult, { kind: "image", dataUrl: "https://example.com/image", size: 1, mtimeMs: 123 })).toBe(false);
    } finally { await client.close(); }
  });
});
