import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { expect, it } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
import type { AssistantWakeFailureReason } from "@asterdesk/shared";

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
type WireMessage = { role: string; content?: unknown; tool_calls?: Call[]; tool_call_id?: string; reasoning_content?: string };
type WireRequest = { messages: WireMessage[]; tools?: { function: { name: string } }[] };
const calls: Call[] = ["read_tasks", "read_reminders"].map((name, index) => ({
  id: `read-${index}`, type: "function", function: { name, arguments: "{}" },
}));
function stream(response: ServerResponse, delta: object, finish: string) {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ id: "fixture", model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }],
    usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\ndata: [DONE]\n\n`);
}

const successCases = [false, true].flatMap(split => [false, true].flatMap(deepseek => [null, "Checked."].map(text => ({ split, deepseek, text }))));
const errorCases = [400, 401, 429, 503].map(status => ({ split: false, deepseek: true, text: null, status }));
const invalidDecisions: { raw: string; finish: "stop" | "length"; reason: AssistantWakeFailureReason }[] = [
  { raw: '{"text":"Complete JSON"}', finish: "length", reason: "response_truncated" },
  { raw: '{"text":', finish: "stop", reason: "decision_json_syntax" },
  { raw: '```json\n{"text":null}\n```', finish: "stop", reason: "decision_json_syntax" },
  { raw: '[]', finish: "stop", reason: "decision_root_invalid" },
  { raw: '{}', finish: "stop", reason: "decision_field_missing" },
  { raw: '{"text":null,"nextWake":null}', finish: "stop", reason: "decision_extra_fields" },
  { raw: '{"text":7}', finish: "stop", reason: "decision_text_type" },
  { raw: JSON.stringify({ text: "x".repeat(4001) }), finish: "stop", reason: "decision_text_too_long" },
  { raw: '', finish: "stop", reason: "decision_text_missing" },
];
it.each([...successCases.map(value => ({ ...value, status: undefined, decision: undefined })),
  ...errorCases.map(value => ({ ...value, decision: undefined })),
  ...invalidDecisions.map(decision => ({ split: false, deepseek: false, text: null, status: undefined, decision }))])(
  "real adapter: split=$split strict relay=$deepseek text=$text status=$status decision=$decision.reason", async ({ split, deepseek, text, status, decision }) => {
  const requests: WireRequest[] = [];
  const violations: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as WireRequest;
    requests.push(body);
    const declared = body.tools?.map(tool => tool.function.name).join(",") === "read_tasks,read_reminders";
    if (!declared) violations.push("Missing read-only tool declarations");
    for (let index = 0; index < body.messages.length; index++) {
      const message = body.messages[index];
      if (!message.tool_calls?.length) continue;
      const results = body.messages.slice(index + 1, index + 1 + message.tool_calls.length);
      if (results.length !== message.tool_calls.length || !results.every((result, offset) =>
        result.role === "tool" && result.tool_call_id === message.tool_calls![offset].id)) violations.push("Broken tool result pairs");
      // Synthetic fixture metadata only; never inspect real user/model reasoning.
      if (deepseek && message.reasoning_content !== "fixture-protocol-marker") violations.push("Lost opaque replay metadata");
    }
    if (violations.length || (status && requests.length > 1)) {
      response.writeHead(status ?? 400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Fixture rejection; Authorization: Bearer secret-fixture; user-body-private", type: "invalid_request_error" } }));
    } else if (requests.length === 1 || (split && requests.length === 2)) {
      const batch = split ? [calls[requests.length - 1]] : calls;
      stream(response, { role: "assistant", ...(deepseek ? { reasoning_content: "fixture-protocol-marker" } : {}),
        tool_calls: batch.map((call, index) => ({ ...call, index })) }, "tool_calls");
    } else stream(response, { content: decision?.raw ?? JSON.stringify({ text }) }, decision?.finish ?? "stop");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing fixture address");
  try {
    const result = await DesktopAgentRuntime.assistantWake({ id: "fixture", name: "Fixture", modelId: deepseek ? "cn:deepseek-fixture" : "fixture",
      apiStyle: "chat_completions", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "fixture-only",
      supportsReasoning: false, supportedThinkingLevels: ["off"] }, {
      sessionId: "assistant", wakePrompt: "Check the current activity.", now: "2027-01-01T12:00:00Z",
      messages: [{ role: "user", content: "I have two items left." }], readData: { tasks: [], reminders: [] },
    }, new AbortController().signal);
    expect(violations).toEqual([]);
    expect(requests).toHaveLength(split ? 3 : 2);
    expect(result.accounting).toMatchObject({ modelRequests: split ? 3 : 2, responses: split ? 3 : 2, readToolCalls: 2 });
    if (status) {
      expect(result).toMatchObject({ text: null, error: "provider_failed", failure: { phase: "tool_followup", request: 2, status } });
      expect(JSON.stringify(result)).not.toMatch(/secret-fixture|user-body-private|Authorization/);
    } else if (decision) {
      expect(result).toMatchObject({ text: null, error: "invalid_response", failure: {
        code: "INVALID_RESPONSE", phase: "tool_followup", request: 2, reason: decision.reason,
        stopReason: decision.finish, textChars: decision.raw.length,
      } });
    } else {
      expect(result.text).toBe(text);
      expect(result.error).toBeUndefined();
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
