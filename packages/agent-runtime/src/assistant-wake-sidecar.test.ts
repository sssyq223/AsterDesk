import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AssistantWakeInput, AssistantWakeResult } from "./assistant-wake.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";

const harness = vi.hoisted(() => ({
  receive: undefined as undefined | ((line: string) => Promise<void>),
  wake: vi.fn<(provider: RuntimeProviderConfig, input: AssistantWakeInput, signal: AbortSignal) => Promise<AssistantWakeResult>>(),
  host: vi.fn(),
}));
vi.mock("./memory-diagnostics.js", () => ({ startMemoryDiagnostics: () => () => {} }));
vi.mock("./native-pi-session.js", () => ({ NATIVE_PI_SESSION_PREFIX: "native-pi:", nativePiService: () => { throw Error("Unexpected native session"); } }));
vi.mock("@asterdesk/shared", async original => ({ ...await original<typeof import("@asterdesk/shared")>(),
  readNdjsonLines: (_input: unknown, receive: (line: string) => Promise<void>) => { harness.receive = receive; } }));
vi.mock("./parent-host-proxy.js", () => ({ ParentHostProxy: class {
  handleParentMessage() { return false; }
  forSession() { return { call: harness.host }; }
} }));
vi.mock("./runtime.js", () => ({ DesktopAgentRuntime: class {
  static assistantWake(provider: RuntimeProviderConfig, input: AssistantWakeInput, signal: AbortSignal) {
    return harness.wake(provider, input, signal);
  }
} }));
let writes: string[];
let beforeExit = process.listeners("exit");
let beforeRejection = process.listeners("unhandledRejection");
let beforeStdin = process.stdin.listeners("end");
const input: AssistantWakeInput = { sessionId: "assistant", messages: [{ role: "user", content: "Latest correction" }],
  instructions: "Current persona", wakePrompt: "Check progress", now: "2027-01-01T12:00:00Z" };
const provider = { id: "fixture", modelId: "selected-current", apiKey: "fixture-only" };
const output: AssistantWakeResult = { text: "staged",
  accounting: { modelRequests: 1, responses: 1, readToolCalls: 0, unreportedRequests: 0 } };
const request = (id: string, method: string, params: Record<string, unknown>) => harness.receive!(JSON.stringify({ id, method, params }));
const params = (wakeId = "wake") => ({ sessionId: input.sessionId, input, provider, wakeId });
beforeEach(async () => {
  beforeExit = process.listeners("exit");
  beforeRejection = process.listeners("unhandledRejection");
  beforeStdin = process.stdin.listeners("end");
  vi.resetModules();
  harness.wake.mockReset().mockResolvedValue(output);
  harness.host.mockReset();
  writes = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { writes.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await import("./sidecar.js");
});
afterEach(() => {
  for (const listener of process.listeners("exit")) if (!beforeExit.includes(listener)) process.removeListener("exit", listener);
  for (const listener of process.listeners("unhandledRejection")) if (!beforeRejection.includes(listener)) process.removeListener("unhandledRejection", listener);
  for (const listener of process.stdin.listeners("end")) if (!beforeStdin.includes(listener)) process.stdin.removeListener("end", listener as () => void);
  vi.restoreAllMocks();
});
it("routes the current supplied model and context without restoring an Agent or emitting transcript events", async () => {
  await request("run", "assistant.wake", params());
  expect(harness.wake).toHaveBeenCalledWith(provider, input, expect.any(AbortSignal));
  expect(harness.host).not.toHaveBeenCalled();
  expect(writes.map(line => JSON.parse(line))).toEqual([{ jsonrpc: "2.0", id: "run", result: output }]);
});
it("cancels a running wake by identity and rejects overlapping model executions", async () => {
  let finish!: (result: AssistantWakeResult) => void;
  harness.wake.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const running = request("run", "assistant.wake", params());
  await request("other", "assistant.wake", params("other"));
  expect(harness.wake).toHaveBeenCalledTimes(1);
  await request("cancel", "assistant.wake.cancel", { sessionId: input.sessionId, wakeId: "wrong" });
  expect(harness.wake.mock.calls[0]![2].aborted).toBe(false);
  await request("cancel2", "assistant.wake.cancel", { sessionId: input.sessionId, wakeId: "wake" });
  expect(harness.wake.mock.calls[0]![2].aborted).toBe(true);
  finish({ ...output, text: null, error: "aborted" });
  await running;
  const frames = writes.map(line => JSON.parse(line));
  expect(frames.find(frame => frame.id === "other").error.message).toMatch(/already running/);
  expect(frames.every(frame => !frame.method)).toBe(true);
});
it("honors cancellation that overtakes admission during worker startup", async () => {
  await request("cancel", "assistant.wake.cancel", { sessionId: input.sessionId, wakeId: "wake" });
  await request("run", "assistant.wake", params());
  expect(harness.wake.mock.calls[0]![2].aborted).toBe(true);
  expect(harness.host).not.toHaveBeenCalled();
});
it("rejects mismatched session context before any model execution", async () => {
  await request("run", "assistant.wake", { ...params(), sessionId: "other" });
  expect(harness.wake).not.toHaveBeenCalled();
  expect(JSON.parse(writes[0]!).error.message).toMatch(/selected provider required/);
});
it("cancels an active wake when its owning parent transport ends", async () => {
  let finish!: (result: AssistantWakeResult) => void;
  harness.wake.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const running = request("run", "assistant.wake", params());
  for (const listener of process.stdin.listeners("end")) {
    if (!beforeStdin.includes(listener)) listener();
  }
  expect(harness.wake.mock.calls[0]![2].aborted).toBe(true);
  finish({ ...output, text: null, error: "aborted" });
  await running;
});

it("returns safe failed-followup diagnostics unchanged without transcript writes", async () => {
  const result: AssistantWakeResult = { text: null, error: "provider_failed",
    accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 },
    failure: { phase: "tool_followup", request: 2, status: 400, code: "PROVIDER_REQUEST_INVALID",
      message: "The provider rejected the request format or parameters." } };
  harness.wake.mockResolvedValueOnce(result);
  await request("failed", "assistant.wake", params());
  expect(writes.map(line => JSON.parse(line))).toEqual([{ jsonrpc: "2.0", id: "failed", result }]);
  expect(harness.host).not.toHaveBeenCalled();
});

it("preserves safe validation enums and false/zero metadata across JSON-RPC without Host writes", async () => {
  const result: AssistantWakeResult = { text: null, error: "invalid_response",
    accounting: { modelRequests: 2, responses: 2, readToolCalls: 2, unreportedRequests: 0 },
    failure: { phase: "tool_followup", request: 2, code: "INVALID_RESPONSE", reason: "response_not_final",
      stopReason: "stop", endTurn: false, textChars: 0,
      message: "The provider result was incomplete or violated the decision contract." } };
  harness.wake.mockResolvedValueOnce(result);
  await request("invalid", "assistant.wake", params());
  expect(writes.map(line => JSON.parse(line))).toEqual([{ jsonrpc: "2.0", id: "invalid", result }]);
  expect(harness.host).not.toHaveBeenCalled();
});
