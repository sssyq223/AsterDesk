import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { genericModelConfig } from "../model-capabilities.js";
import { DesktopAgentRuntime } from "../runtime.js";
import { clearTrustedExtensionCache } from "./runner.js";

const MARKER = "CTX-MARKER";

// Spec 16 §6, issue #1838: `context` fires before every provider request of a
// run, the first one included, and its replacement shapes only that request.
it.each(["ordinary", "managed", "oversized", "missing", "throwing", "veto-only", "soft", "other-owner", "oversized-follow-up"] as const)(
  "projects each request without persisting the replacement (%s)", async (scenario) => {
  const managed = scenario !== "ordinary";
  const blocked = managed && scenario !== "managed" && scenario !== "soft";
  const root = mkdtempSync(join(tmpdir(), "pi-context-event-"));
  const requests: Array<{ messages: unknown[] }> = [];
  // The first request answers with a tool call, so run 1 also has a follow-up
  // request after the tool result; every later request answers with text.
  const replies = [true, false, false];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const call = replies.shift() ?? false;
    const delta = call
      ? { role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "missing_tool", arguments: "{}" } }] }
      : { role: "assistant", content: "Ready." };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end([
      `data: ${JSON.stringify({ id: "fixture", choices: [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }] })}`,
      "data: [DONE]",
    ].join("\n\n") + "\n\n");
  });
  const transcriptEvents: unknown[] = [];
  let runtime: DesktopAgentRuntime | undefined;
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const entry = join(root, "context.ts");
    writeFileSync(entry, `export default function (pi) {
      let calls = 0;
      if (${managed}) pi.on("session_before_compact", () => ({ cancel: true }));
      if (${scenario === "veto-only"}) return;
      pi.on("context", (event) => {
        const sequence = ++calls;
        const messages = event.messages;
        if (${managed}) {
          if (${scenario === "throwing"}) throw new Error("Projection failed");
          if (${scenario === "missing"}) return;
          if (${scenario === "oversized"} || (${scenario === "oversized-follow-up"} && sequence === 2)) return { messages };
          const start = messages.findLastIndex(m => m.role === "user");
          return { messages: [...messages.slice(start), { role: "user", content: "${MARKER}-" + sequence, timestamp: 0 }] };
        }
        if (sequence === 1) messages.find(m => m.role === "user").content = "Edited first turn.";
        const visible = sequence === 3 ? messages.slice(-1) : messages;
        return { messages: [...visible, { role: "user", content: "${MARKER}-" + sequence, timestamp: 0 }] };
      });
    }`);
    const other = join(root, "other.ts");
    if (scenario === "other-owner") {
      writeFileSync(other, `export default function (pi) {
        pi.on("context", (event) => ({ messages: event.messages.slice(-1) }));
      }`);
    }
    runtime = new DesktopAgentRuntime({
      host: {
        call: async <T>(method: string): Promise<T> => {
          if (method === "memory.settings.get") return { enabled: false } as T;
          throw new Error(`Unexpected host call: ${method}`);
        },
        onNotification: () => () => {},
      },
      sessionId: "context-event-fixture",
      projectPath: root,
      mode: "agent",
      thinkingLevel: "off",
      history: managed ? [{ id: "old", role: "user", createdAt: "2026-01-01T00:00:00Z",
        content: "NOT-FOR-WIRE" + "x".repeat(scenario === "soft" ? 62_000 : 90_000) }] : [],
      compactionSettings: { enabled: managed, reserveTokens: 0, keepRecentTokens: 0 },
      provider: {
        id: "fixture", name: "Fixture", apiKey: "", authKind: "none",
        baseUrl: `http://127.0.0.1:${address.port}/v1`, modelId: "fixture",
        supportsReasoning: false, supportedThinkingLevels: ["off"],
        modelConfig: { ...genericModelConfig("fixture", "http://127.0.0.1/v1"), contextWindow: 32_000, maxTokens: 4_000 },
      },
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      trustedExtensions: [
        { id: "context", entry, label: "Context", root, source: "plugin" },
        ...(scenario === "other-owner" ? [{ id: "other", entry: other, label: "Other", root, source: "plugin" as const }] : []),
      ],
      onEvent: ({ event }) => {
        if (event.type === "error" || event.type === "compaction_start") transcriptEvents.push(event);
        if (event.type === "message_end" || event.type === "tool_start" || event.type === "tool_end") {
          transcriptEvents.push(structuredClone(event));
        }
      },
    });
    await runtime.loadTrustedExtensions();
    await runtime.prompt("First turn.");
    if (blocked) {
      expect(requests).toHaveLength(scenario === "oversized-follow-up" ? 1 : 0);
      expect(JSON.stringify(requests)).not.toContain("NOT-FOR-WIRE");
      expect(JSON.stringify(transcriptEvents)).toContain("CONTEXT_COMPACTION_FAILED");
      return;
    }
    await runtime.prompt("Second turn.");
    if (managed) {
      expect(JSON.stringify(requests)).not.toContain("NOT-FOR-WIRE");
      expect(JSON.stringify(transcriptEvents)).not.toContain("compaction_start");
      await expect(runtime.compactManually()).rejects.toMatchObject({ errorCode: "CONTEXT_COMPACTION_FAILED" });
    }

    // Run 1: first request (tool call) + follow-up after the tool result. Run 2: first request.
    expect(requests).toHaveLength(3);
    const bodies = requests.map(({ messages }) => JSON.stringify(messages));
    for (const [index, body] of bodies.entries()) {
      expect(body.split(MARKER)).toHaveLength(2);
      expect(body).toContain(`${MARKER}-${index + 1}`);
    }
    expect(bodies[0]).toContain(managed ? "First turn." : "Edited first turn.");
    expect(bodies[1]).toContain("First turn.");
    expect(bodies[1]).not.toContain("Edited first turn.");
    expect(bodies[1]).toContain('"tool_call_id":"call-1"');
    expect(bodies[2]).toContain("Second turn.");
    expect(bodies[2]).not.toContain("First turn.");
    expect(bodies[2]).not.toContain("call-1");
    const transcript = JSON.stringify(transcriptEvents);
    expect(transcript).toContain("Ready.");
    expect(transcript).toContain("call-1");
    expect(transcript).not.toContain(MARKER);
    expect(transcript).not.toContain("Edited first turn.");
  } finally {
    await runtime?.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearTrustedExtensionCache();
    rmSync(root, { recursive: true, force: true });
  }
});
