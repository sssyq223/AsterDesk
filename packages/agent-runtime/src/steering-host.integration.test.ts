import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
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
  const calls = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  const notifications = new Set<HostNotificationHandler>();
  const host: RuntimeHost = {
    call: <T>(method: string, params?: unknown) => new Promise<T>((resolve, reject) => {
      const id = ++sequence;
      calls.set(id, { resolve, reject });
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
  const ready = (callId: string) => new Promise<void>(resolve => {
    const unsubscribe = host.onNotification!((method, params: any) => {
      if (method === "tools.output" && params.toolCallId === callId && params.chunk.includes("READY")) {
        unsubscribe(); resolve();
      }
    });
  });
  try {
    await host.call("app.handshake", { protocolVersion: 11 });
    const created = await host.call<any>("session.create", { title: "Isolated steering", mode: "agent", projectPath: directory });
    const sessionId = created.session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    const releasePath = join(directory, "release").replaceAll("'", "''");
    const command = `Write-Output READY; while (!(Test-Path -LiteralPath '${releasePath}')) { Start-Sleep -Milliseconds 50 }; Write-Output FINISHED`;
    runtime = new DesktopAgentRuntime({
      host, sessionId, mode: "agent", thinkingLevel: "medium", projectPath: directory,
      commandShell: { id: "windows-powershell", label: "Windows PowerShell", dialect: "powershell", available: true, isDefault: true },
      provider: {
        id: "local", name: "Local fixture", modelId: "fixture", baseUrl: "http://127.0.0.1:1/v1", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"],
      },
      onEvent: () => {},
    });
    const agent = (runtime as any).agent;
    const requests: any[] = [];
    agent.streamFunction = (_model: unknown, context: any) => {
      requests.push(structuredClone(context.messages));
      const first = requests.length === 1 || requests.length === 3;
      const secondCommand = requests.length === 3;
      const stream = createAssistantMessageEventStream();
      const answer = {
        role: "assistant", api: "openai-completions", provider: "local", model: "fixture", timestamp: Date.now(),
        content: first ? [{ type: "toolCall", id: secondCommand ? "real-stop" : "real-bash", name: "Bash", arguments: { command: secondCommand ? "Write-Output READY; Start-Sleep -Seconds 60" : command, timeout: 60 } }] : [{ type: "text", text: "Received while the command is still running." }],
        stopReason: first ? "toolUse" : "stop",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } as AssistantMessage;
      queueMicrotask(() => stream.push({ type: "done", reason: first ? "toolUse" : "stop", message: answer }));
      return stream;
    };
    const running = ready("real-bash");
    const turn = runtime.prompt("Run the fixture", "initial", "fixture-turn");
    await running;
    runtime.steer({ text: "Answer now" }, "fixture-turn", {
      id: "steer", role: "user", content: "Answer now", status: "complete", createdAt: new Date().toISOString(),
    }, { yield: true });
    await turn;
    expect(requests).toHaveLength(2);
    expect(requests[1].some((m: any) => m.role === "user" && typeof m.content === "string" && m.content.endsWith("\nAnswer now"))).toBe(true);
    const bash = agent.state.tools.find((tool: any) => tool.name === "Bash");
    const taskId = JSON.parse(requests[1].find((m: any) => m.role === "toolResult").content[0].text).taskId;
    expect(await bash.execute("inspect", { action: "status", taskId })).toMatchObject({ details: { status: "running" } });
    await writeFile(join(directory, "release"), "release only this test command");
    expect(await bash.execute("collect", { action: "wait", taskId })).toMatchObject({ details: { exitCode: 0, stdout: expect.stringContaining("FINISHED") } });

    // A second real command is stopped by its opaque handle, never by PID/name.
    const nextReady = ready("real-stop");
    const secondTurn = runtime.prompt("Run another command", "second", "second-turn");
    await nextReady;
    runtime.steer({ text: "Return control" }, "second-turn", {
      id: "yield-second", role: "user", content: "Return control", status: "complete", createdAt: new Date().toISOString(),
    }, { yield: true });
    await secondTurn;
    const second = requests[3].find((m: any) => m.role === "toolResult" && m.toolCallId === "real-stop");
    expect(second.details).toMatchObject({ status: "running" });
    const stopped = await bash.execute("stop", { action: "stop", taskId: second.details.taskId });
    expect(stopped.isError).toBe(true);
    expect(JSON.stringify(stopped.details)).toContain("TOOL_ABORTED");
  } finally {
    await runtime?.dispose();
    child.stdin.end();
    // Only the isolated host started above is eligible for cleanup.
    const timer = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(timer);
    lines.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30000);
