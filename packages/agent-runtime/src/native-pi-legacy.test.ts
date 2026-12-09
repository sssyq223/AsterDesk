import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NativePiSessionService } from "./native-pi-session.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(version: unknown) {
  const root = mkdtempSync(join(tmpdir(), "asterdesk-native-legacy-"));
  roots.push(root);
  const sessionRoot = join(root, "sessions");
  const project = join(root, "project");
  mkdirSync(sessionRoot);
  mkdirSync(project);
  const file = join(sessionRoot, "legacy.jsonl");
  const messages = [
    { role: "user", content: "legacy question" },
    { role: "assistant", content: [{ type: "thinking", thinking: "saved reasoning" }, { type: "text", text: "legacy answer" }] },
    { role: "toolResult", toolCallId: "call-1", toolName: "Read", content: [{ type: "text", text: "saved tool output" }] },
    { role: "user", content: "second question" },
    { role: "assistant", content: [{ type: "text", text: "second answer" }] },
  ];
  const entries = [
    { type: "session", version, id: "legacy-id", timestamp: "2026-12-02T00:00:00.000Z", cwd: project },
    ...messages.map((message, index) => ({
      type: "message",
      ...(version === 2 ? { id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null } : {}),
      timestamp: `2026-12-02T00:00:0${index + 1}.000Z`,
      message,
    })),
  ];
  writeFileSync(file, entries.map(entry => JSON.stringify(entry)).join("\n") + "\n");
  const modelRuntimeFactory = vi.fn(async () => { throw new Error("Offline fixture has no providers"); });
  const service = new NativePiSessionService({ agentDir: root, sessionRoot, modelRuntimeFactory });
  return { file, sessionRoot, service, modelRuntimeFactory };
}

describe("legacy native Pi browsing", () => {
  it.each([undefined, 1, 2, "1.0.0"])("lists, opens, searches and reopens version %s without changing the source", async version => {
    const f = fixture(version);
    const before = readFileSync(f.file);
    const mtime = statSync(f.file).mtimeMs;
    const [summary] = await f.service.list();
    expect(summary).toMatchObject({
      source: "pi-native", title: "legacy question", messageCount: 5,
      readOnlyReason: "legacy-format", capabilities: { canPrompt: false },
    });
    const detail = f.service.detail(summary.id)!;
    expect(detail.messages.map(message => [message.role, message.content])).toEqual([
      ["user", "legacy question"], ["assistant", "legacy answer"],
      ["tool", "saved tool output"], ["user", "second question"], ["assistant", "second answer"],
    ]);
    expect(detail.messages[1].thinking).toBe("saved reasoning");
    expect(detail.messages[2]).toMatchObject({ toolCallId: "call-1", toolName: "Read" });
    expect(detail.readOnlyReason).toBe("legacy-format");
    const [hit] = (await f.service.search("legacy answer")).hits;
    expect(hit.matches[0].messageId).toBe(detail.messages[1].id);
    const centered = f.service.detail(summary.id, { messageAround: hit.matches[0].messageId, messageLimit: 1 });
    expect(centered?.messages[0].content).toBe("legacy answer");
    const refreshed = (await f.service.list())[0];
    expect(f.service.detail(refreshed.id)?.messages).toEqual(detail.messages);
    const latest = f.service.detail(summary.id, { conversationLimit: 1 });
    expect(latest?.messages.map(message => message.content)).toEqual(["second question", "second answer"]);
    await expect(f.service.prompt(summary.id, "must not write", () => {})).rejects.toMatchObject({ errorCode: "NATIVE_PI_LEGACY_FORMAT" });
    expect(() => f.service.fork({ id: summary.id })).toThrow(/legacy-format/);
    expect(readFileSync(f.file)).toEqual(before);
    expect(statSync(f.file).mtimeMs).toBe(mtime);
    expect(readdirSync(f.sessionRoot)).toEqual(["legacy.jsonl"]);
  });
});
