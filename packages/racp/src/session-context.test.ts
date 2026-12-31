import { expect, it, vi } from "vitest";
import { fakeOperations, harness, OWNER_TOKEN, summary, VIEWER_TOKEN } from "./test-harness.js";

it("allows a viewer to read only a listed session by id", async () => {
  const result = { sessionId: "s1", branch: "feat/mobile", detached: false, files: null, todos: null };
  const context = vi.fn(async () => result);
  const { sessions } = fakeOperations(new Map([["s1", summary("s1")]]));
  const h = await harness({ operations: { sessions: { ...sessions, context } } });
  const { client } = await h.connect(VIEWER_TOKEN);
  try {
    for (const params of [{ sessionId: "s1", path: "/outside" }, { sessionId: "" }, {}]) {
      await expect(client.request("session/context", params)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    await expect(client.request("session/context", { sessionId: "s2" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(context).not.toHaveBeenCalled();
    expect(await client.request("session/context", { sessionId: "s1" })).toEqual(result);
    expect(context).toHaveBeenCalledWith("s1");
    context.mockRejectedValueOnce(new Error("private path"));
    await expect(client.request("session/context", { sessionId: "s1" })).rejects.toMatchObject({
      code: "CAPABILITY_UNAVAILABLE", message: "Session context is unavailable",
    });
    context.mockResolvedValueOnce({ ...result, sessionId: "s2" });
    await expect(client.request("session/context", { sessionId: "s1" })).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally { await client.close(); }
});

it("keeps existing session operations usable without the optional capability", async () => {
  const h = await harness();
  const { client } = await h.connect(OWNER_TOKEN);
  try {
    await expect(client.request("session/context", { sessionId: "s1" })).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE" });
    await expect(client.request("session/get", { sessionId: "s1" })).resolves.toBeDefined();
  } finally { await client.close(); }
});
