import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { OAUTH_AUTH_KIND } from "@asterdesk/shared";
import { RUN_LIMITS, type RunInbound, type RunOutbound, type RunResult, type RunStart } from "./plugin-run-protocol.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const entry = fileURLToPath(new URL("../dist/plugin-run-sidecar.js", import.meta.url));
const bundledEntry = fileURLToPath(new URL("../dist-bundle/plugin-run-sidecar.js", import.meta.url));
beforeAll(() => {
  // Compare emitted and packaged processes using identical offline provider fixtures.
  execFileSync(process.execPath, [fileURLToPath(new URL("../../../node_modules/typescript/bin/tsc", import.meta.url)), "-p", "packages/agent-runtime/tsconfig.json"], { cwd: root, stdio: "pipe" });
  execFileSync(process.execPath, ["packages/agent-runtime/scripts/bundle.mjs"], { cwd: root, stdio: "pipe" });
}, 60_000);

type WireMessage = { role: string; content?: unknown; tool_call_id?: string };
type WireRequest = { messages: WireMessage[]; tools?: { function: { name: string } }[]; max_tokens?: number; max_completion_tokens?: number };
function request(baseUrl: string, extra: Partial<RunStart["input"]> = {}): RunStart {
  return { type: "start", runId: "process-fixture", thinkingLevel: "off",
    provider: { id: "fixture", name: "Fixture", apiKey: "launch-fixture", authKind: "none", modelId: "fixture", baseUrl,
      apiStyle: "chat_completions", supportsReasoning: false, supportedThinkingLevels: ["off"] },
    input: { modelKey: "fixture/fixture", permissionMode: "acceptEdits", messages: [{ role: "assistant", content: "Earlier reply" }, { role: "user", content: "Change the file" }], ...extra }, tools: [] };
}
function sse(round: number, tool?: { name: string; args: object }, includeUsage: boolean | { input: number; output: number } = true): string {
  const delta = tool ? { tool_calls: [{ index: 0, id: `call-${round}`, type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] } : { content: "Finished." };
  const counters = typeof includeUsage === "object" ? includeUsage : { input: 7, output: 2 };
  return `data: ${JSON.stringify({ id: `reply-${round}`, model: "fixture", choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }],
    ...(includeUsage ? { usage: { prompt_tokens: counters.input, completion_tokens: counters.output, total_tokens: counters.input + counters.output } } : {}) })}\n\ndata: [DONE]\n\n`;
}
async function listen(handler: RequestListener): Promise<{ server: Server; baseUrl: string }> {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected loopback address");
  return { server, baseUrl: `http://127.0.0.1:${address.port}/v1` };
}
async function close(server: Server): Promise<void> { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
function childRun(start: RunStart, onFrame?: (frame: RunOutbound, send: (message: RunInbound) => void, child: ChildProcessWithoutNullStreams) => void, processEntry = entry) {
  const child = spawn(process.execPath, [processEntry], { cwd: root, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const frames: RunOutbound[] = [];
  let stderr = "";
  let result: RunResult | undefined;
  let failure: unknown;
  const send = (message: RunInbound) => child.stdin.write(JSON.stringify(message) + "\n");
  child.stderr.on("data", chunk => { stderr += String(chunk); });
  child.stdin.on("error", () => { /* Exit is asserted below. */ });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    try {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(RUN_LIMITS.frameBytes);
      const frame = JSON.parse(line) as RunOutbound;
      frames.push(frame);
      if (frame.type === "result") result = frame.result;
      onFrame?.(frame, send, child);
    } catch (error) { failure = error; child.kill(); }
  });
  const completed = new Promise<{ code: number | null; result: RunResult | undefined; frames: RunOutbound[]; stderr: string }>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error("Sidecar fixture deadline")); }, 15_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer); lines.close();
      if (failure) reject(failure);
      else if (code !== 0 || stderr) reject(new Error(`Sidecar fixture exited ${code}: ${stderr}`));
      else resolve({ code, result, frames, stderr });
    });
  });
  send(start);
  return { child, send, completed };
}

describe("one-run compiled sidecar / real pi adapter", () => {
  it.each([{ format: "tsc", entry }, { format: "bundle", entry: bundledEntry }])("$format: runs model -> native Read/Edit bridge -> follow-up -> final over bounded stdio and per-request OAuth", async ({ entry: processEntry }) => {
    const requests: WireRequest[] = [];
    const authorizations: (string | undefined)[] = [];
    const { server, baseUrl } = await listen((req, res) => {
      let body = "";
      req.on("data", chunk => { body += String(chunk); });
      req.on("end", () => {
        authorizations.push(req.headers.authorization);
        requests.push(JSON.parse(body) as WireRequest);
        const round = requests.length;
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(sse(round, round === 1 ? { name: "Read", args: { path: "fixture.ts" } }
          : round === 2 ? { name: "Edit", args: { path: "fixture.ts", tag: "ABCD", ops: "PUT 1.=1:\n+after" } } : undefined));
      });
    });
    const start = request(baseUrl, { tools: ["Read", "Edit"] });
    start.provider.authKind = OAUTH_AUTH_KIND;
    start.tools = [
      { name: "Read", description: "Native Read", parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
      { name: "Edit", description: "Native line Edit", parameters: { type: "object", properties: { path: { type: "string" }, tag: { type: "string" }, ops: { type: "string" } }, required: ["path", "tag", "ops"] } },
    ];
    let authCalls = 0;
    let file = "before";
    const toolNames: string[] = [];
    const run = childRun(start, (frame, send) => {
      if (frame.type === "auth") { authCalls++; send({ type: "authResult", id: frame.id, auth: { apiKey: "resolved-fixture" } }); }
      if (frame.type === "tool") {
        toolNames.push(frame.name);
        if (frame.name === "Read") {
          send({ type: "control", action: "pause" });
          send({ type: "toolResult", id: frame.id, result: { ok: true, content: `[fixture.ts#ABCD]\n1:${file}` } });
        } else {
          expect(frame.args).toEqual({ path: "fixture.ts", tag: "ABCD", ops: "PUT 1.=1:\n+after" });
          file = "after";
          send({ type: "toolResult", id: frame.id, result: { ok: true, content: "saved" } });
        }
      }
      if (frame.type === "event" && frame.event.state === "paused") {
        expect(requests).toHaveLength(1);
        send({ type: "control", action: "send", messages: [{ id: "follow-up-id", role: "user", content: "Preserve all other lines" }] });
        send({ type: "control", action: "resume" });
      }
    }, processEntry);
    try {
      const output = await run.completed;
      expect(output.code, output.stderr + JSON.stringify(output.frames)).toBe(0);
      expect(output.stderr).toBe("");
      expect(output.result).toMatchObject({ stopReason: "completed", text: "Finished.", turns: 3, toolCalls: 2,
        usage: { inputTokens: 21, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0, incomplete: false }, undeliveredMessageIds: [] });
      expect(toolNames).toEqual(["Read", "Edit"]);
      expect(file).toBe("after");
      expect(authCalls).toBe(3);
      expect(authorizations).toEqual(Array(3).fill("Bearer resolved-fixture"));
      expect(requests[0].messages.filter(m => m.role !== "system").map(m => m.role)).toEqual(["assistant", "user"]);
      expect(requests[1].messages.at(-1)).toMatchObject({ role: "user", content: "Preserve all other lines" });
      expect(requests[2].messages.some(m => m.role === "tool" && m.tool_call_id)).toBe(true);
      expect(requests[0].tools?.map(t => t.function.name)).toEqual(["Read", "Edit"]);
      expect(output.frames.at(-1)?.type).toBe("result");
    } finally { run.child.kill(); await close(server); }
  }, 20_000);

  it("treats absent wire usage as incomplete and fails closed at the token budget", async () => {
    const { server, baseUrl } = await listen((_req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(sse(1, undefined, false)); });
    const run = childRun(request(baseUrl, { maxTokens: 100 }));
    try { expect((await run.completed).result).toMatchObject({ stopReason: "max_tokens", usage: { incomplete: true } }); }
    finally { run.child.kill(); await close(server); }
  }, 20_000);

  it("does not strip explicit output limits on opaque 400 errors or expose provider details", async () => {
    let requests = 0;
    const { server, baseUrl } = await listen((_req, res) => { requests++; res.writeHead(400); res.end(); });
    const run = childRun(request(baseUrl, { maxTokens: 100 }));
    try {
      const output = await run.completed;
      expect(requests).toBe(1);
      expect(output.result).toMatchObject({ stopReason: "failed", error: { code: "MODEL_FAILED", stage: "model", retryable: false }, usage: { incomplete: true } });
      expect(JSON.stringify(output.frames)).not.toContain("status code");
    } finally { run.child.kill(); await close(server); }
  }, 20_000);

  it("EOF aborts a paused run and preserves accepted undelivered IDs", async () => {
    const run = childRun(request("http://127.0.0.1:1/v1"), (frame, send, child) => {
      if (frame.type === "event" && frame.event.state === "paused") {
        send({ type: "control", action: "send", messages: [{ id: "pending-id", role: "user", content: "Queued" }] });
        child.stdin.end();
      }
    });
    run.send({ type: "control", action: "pause" });
    const output = await run.completed;
    expect(output.result).toMatchObject({ stopReason: "cancelled", pendingMessageCount: 1, undeliveredMessageIds: ["pending-id"] });
    expect(output.stderr).toBe("");
    expect(output.frames.at(-1)?.type).toBe("result");
  }, 20_000);

  it("rejects arbitrary host proxy frames and reports sanitized terminal failure", async () => {
    const run = childRun(request("http://127.0.0.1:1/v1"), (frame, _send, child) => {
      if (frame.type === "event" && frame.event.state === "paused") child.stdin.write('{"type":"host.proxy","method":"secret-value"}\n');
    });
    run.send({ type: "control", action: "pause" });
    const output = await run.completed;
    expect(output.result?.stopReason).toBe("failed");
    expect(JSON.stringify(output.frames)).not.toContain("secret-value");
  }, 20_000);

  it("preserves explicit zero wire usage instead of treating it as missing", async () => {
    const { server, baseUrl } = await listen((_req, res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }); res.end(sse(1, undefined, { input: 0, output: 0 })); });
    const run = childRun(request(baseUrl, { maxTokens: 1 }));
    try { expect((await run.completed).result).toMatchObject({ stopReason: "completed", usage: { inputTokens: 0, outputTokens: 0, incomplete: false } }); }
    finally { run.child.kill(); await close(server); }
  }, 20_000);

  it("returns a sanitized setup result for a forbidden grant", async () => {
    const start = request("http://127.0.0.1:1/v1");
    start.tools = [{ name: "Bash", description: "Not allowed", parameters: { type: "object" } }];
    expect((await childRun(start).completed).result).toMatchObject({ stopReason: "failed", turns: 0, error: { code: "INVALID_SETUP", stage: "setup" } });
  }, 20_000);

  it("fails a live run on oversized input without emitting an oversized result", async () => {
    const run = childRun(request("http://127.0.0.1:1/v1"), (frame, _send, child) => {
      if (frame.type === "event" && frame.event.state === "paused") child.stdin.write("x".repeat(RUN_LIMITS.frameBytes + 1) + "\n");
    });
    run.send({ type: "control", action: "pause" });
    expect((await run.completed).result?.stopReason).toBe("failed");
  }, 20_000);
});
