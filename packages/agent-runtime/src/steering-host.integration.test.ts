import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import type { Agent } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@earendil-works/pi-ai";
import { isRecord } from "./agent-messages.js";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeHost, HostNotificationHandler } from "./host-client.js";

// Opt-in real Host/Windows Job boundary, isolated from user data and processes.
const binary = process.env.ASTERDESK_TEST_HOST_BINARY;
it.skipIf(!binary || process.platform !== "win32")("steers during a real foreground command, collects it once, and stops only the requested command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "asterdesk-steering-"));
  const child = spawn(binary!, [], {
    env: { ...process.env, ASTERDESK_DATA_DIR: directory },
    windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.resume();
  let sequence = 0;
  const calls = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const notifications = new Set<HostNotificationHandler>();
  const host: RuntimeHost = {
    call: <T>(method: string, params?: unknown) => new Promise<T>((resolve, reject) => {
      const id = ++sequence;
      calls.set(id, { resolve: value => resolve(value as T), reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    }),
    onNotification: handler => { notifications.add(handler); return () => { notifications.delete(handler); }; },
  };
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const message = JSON.parse(line);
    if (message.id !== undefined) {
      const pending = calls.get(message.id);
      calls.delete(message.id);
      if (message.error) pending?.reject(new Error(JSON.stringify(message.error)));
      else pending?.resolve(message.result);
    } else {
      for (const notify of notifications) notify(message.method, message.params);
    }
  });
  const exited = new Promise<void>(resolve => child.once("exit", () => {
    for (const pending of calls.values()) pending.reject(new Error("Test host exited"));
    calls.clear();
    resolve();
  }));
  let runtime: DesktopAgentRuntime | undefined;
  async function bounded<T>(work: Promise<T>, label: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for " + label)), 10000);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    await host.call("app.handshake", { protocolVersion: 11 });
    const created = await host.call<{ session: { id: string } }>("session.create", { title: "Isolated steering", mode: "agent", projectPath: directory });
    const sessionId = created.session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    const releasePath = join(directory, "release").replaceAll("'", "''");
    const command = `Write-Output READY; while (!(Test-Path -LiteralPath '${releasePath}')) { Start-Sleep -Milliseconds 50 }; Write-Output FINISHED`;
    const active = new DesktopAgentRuntime({
      host, sessionId, mode: "agent", thinkingLevel: "medium", projectPath: directory,
      commandShell: { id: "windows-powershell", label: "Windows PowerShell", dialect: "powershell", available: true, isDefault: true },
      provider: {
        id: "local", name: "Local fixture", modelId: "fixture", baseUrl: "http://127.0.0.1:1/v1", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      onEvent: () => {},
    });
    runtime = active;
    const agent = (active as unknown as { agent: Agent }).agent;
    const bash = agent.state.tools.find(tool => tool.name === "Bash");
    if (!bash) throw new Error("Missing Bash tool");
    async function yieldCommand(callId: string, script: string): Promise<string> {
      const requests: Message[][] = [];
      agent.streamFunction = (_model, context) => {
        requests.push(structuredClone(context.messages));
        const first = requests.length === 1;
        const stream = createAssistantMessageEventStream();
        const answer: AssistantMessage = {
          role: "assistant", api: "openai-completions", provider: "local", model: "fixture", timestamp: Date.now(),
          content: first ? [{ type: "toolCall", id: callId, name: "Bash", arguments: { command: script, timeout: 60 } }] : [{ type: "text", text: "Received while the command is still running." }],
          stopReason: first ? "toolUse" : "stop",
          usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        queueMicrotask(() => stream.push({ type: "done", reason: first ? "toolUse" : "stop", message: answer }));
        return stream;
      };
      const turnId = callId + "-turn";
      let unsubscribe: (() => void) | undefined;
      const ready = new Promise<void>(resolve => {
        unsubscribe = host.onNotification!((method, params) => {
          if (method === "tools.output" && isRecord(params) && params.toolCallId === callId &&
              typeof params.chunk === "string" && params.chunk.includes("READY")) resolve();
        });
      });
      try {
        const turn = active.prompt("Run the fixture", callId + "-input", turnId);
        await bounded(Promise.race([ready, turn.then(() => {
          throw new Error(callId + " ended before READY");
        })]), callId + " READY");
        expect(active.steer({ text: "Answer now" }, turnId, {
          id: callId + "-steer", role: "user", content: "Answer now", status: "complete", createdAt: new Date().toISOString(),
        }, { yield: true })).toEqual({ accepted: true, turnId });
        await bounded(turn, callId + " yield");
      } finally {
        unsubscribe?.();
      }
      expect(requests).toHaveLength(2);
      expect(requests[1].at(-1)).toMatchObject({
        role: "user", content: expect.stringMatching(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\nAnswer now$/),
      });
      const result = requests[1].find(m => m.role === "toolResult" && m.toolCallId === callId);
      const block = result?.role === "toolResult" && result.content[0];
      if (!block || block.type !== "text") throw new Error("Missing command result for " + callId);
      const handle = JSON.parse(block.text);
      expect(handle).toMatchObject({ status: "running", reason: "user_message", taskId: expect.any(String) });
      return handle.taskId;
    }
    const taskId = await yieldCommand("real-bash", command);
    const secondId = await yieldCommand("real-stop", "Write-Output READY; Start-Sleep -Seconds 60");
    expect(secondId).not.toBe(taskId);
    const stopped = await bash.execute("stop", { action: "stop", taskId: secondId });
    expect(stopped).toMatchObject({ isError: true });
    expect(JSON.stringify(stopped.details)).toContain("TOOL_ABORTED");

    // The first command must still be live after stopping the second by handle.
    expect(await bash.execute("inspect", { action: "status", taskId })).toMatchObject({ details: { status: "running" } });
    await writeFile(join(directory, "release"), "release only this test command");
    expect(await bash.execute("collect", { action: "wait", taskId })).toMatchObject({ details: { exitCode: 0, stdout: expect.stringContaining("FINISHED") } });
  } finally {
    // Only the isolated host started above is eligible for cleanup.
    const timer = setTimeout(() => child.kill(), 5000);
    try {
      await runtime?.dispose();
    } finally {
      child.stdin.end();
      await exited;
      clearTimeout(timer);
      lines.close();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}, 60000);
