import { describe, expect, it, vi } from "vitest";
import type { RuntimeHost } from "./host-client.js";
import { viewImageFromHost } from "./view-image-host.js";

const request = { sessionId: "session", toolCallId: "image", path: "D:/images/photo.png" };
const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const valid = { ok: true, content: { path: request.path, data: data.toString("base64"), size: data.length, mimeType: "image/png" } };
function hostWith(result: unknown): RuntimeHost {
  const host: RuntimeHost = { call: async <T>() => result as T };
  vi.spyOn(host, "call");
  return host;
}

describe("ViewImage Host bridge", () => {
  it.each(["TOOL_DENIED", "TOOL_ABORTED", "WORKSPACE_PATH_DENIED"])("preserves %s without returning image blocks", async code => {
    const result = await viewImageFromHost(hostWith({ ok: false, errorCode: code, content: { error: "blocked" } }), request);
    expect(result).toMatchObject({ isError: true, details: { errorCode: code } });
    expect(result.content.every(block => block.type === "text")).toBe(true);
  });

  it.each([
    undefined,
    { ok: true, content: {} },
    { ok: true, content: { ...valid.content, size: 16 * 1024 * 1024 + 1 } },
    { ok: true, content: { ...valid.content, size: 0 } },
    { ok: true, content: { ...valid.content, mimeType: "image/jpeg" } },
    { ok: true, content: { ...valid.content, data: Buffer.from("<html>").toString("base64"), size: 6 } },
  ])("rejects malformed Host data", async reply => {
    await expect(viewImageFromHost(hostWith(reply), request)).rejects.toThrow();
  });

  it("does not start an already cancelled call", async () => {
    const host = hostWith(valid);
    const result = await viewImageFromHost(host, request, AbortSignal.abort());
    expect(result).toMatchObject({ isError: true, details: { errorCode: "TOOL_ABORTED" } });
    expect(host.call).not.toHaveBeenCalled();
  });

  it("cancels a pending permission and discards a late successful reply", async () => {
    let release!: (value: unknown) => void;
    const pending = new Promise<unknown>(resolve => { release = resolve; });
    const call = vi.fn(async (method: string, _params?: unknown) => method === "tools.execute" ? await pending : {});
    const host: RuntimeHost = { call: async <T>(method: string, params?: unknown) => await call(method, params) as T };
    const controller = new AbortController();
    const result = viewImageFromHost(host, request, controller.signal);
    controller.abort();
    release(valid);
    expect(await result).toMatchObject({ isError: true, details: { errorCode: "TOOL_ABORTED" } });
    expect(call).toHaveBeenCalledWith("tools.abort", { sessionId: "session", toolCallId: "image" });
    const count = call.mock.calls.length;
    controller.abort();
    expect(call.mock.calls).toHaveLength(count);
  });

  it("forwards delegate scope and removes its abort listener after settlement", async () => {
    const host = hostWith(valid);
    const controller = new AbortController();
    expect(await viewImageFromHost(host, { ...request, permissionScope: "ask" }, controller.signal)).not.toHaveProperty("isError", true);
    controller.abort();
    expect(host.call).toHaveBeenCalledTimes(1);
    expect(host.call).toHaveBeenCalledWith("tools.execute", expect.objectContaining({ permissionScope: "ask" }));
  });
});
