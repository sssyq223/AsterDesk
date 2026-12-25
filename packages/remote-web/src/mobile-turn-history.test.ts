import { afterEach, expect, it, vi } from "vitest";
import { flushSync } from "react-dom";
import { groupHistoryTurns } from "../browser/history.js";
import { clearTranscript, renderTranscript } from "../browser/transcript.js";
import type { TranscriptMessage } from "../browser/transcript-reuse.js";

// Minimal DOM boundary for ReactDOM's real reconciliation and delegated clicks.
// Unlike static markup this exercises local disclosure state across prepends.
function transcriptRoot() {
 const clicks: ((event: object) => void)[] = [];
 class Node {
  children: Node[] = []; attributes: Record<string, string> = {}; style = {};
  ownerDocument = doc; parentNode?: Node; nodeValue = "";
  constructor(readonly tagName: string, readonly nodeType = 1) {}
  get nodeName() { return this.tagName; }
  get firstChild() { return this.children[0]; }
  get textContent(): string { return this.nodeValue + this.children.map(child => child.textContent).join(""); }
  set textContent(value: string) { this.nodeValue = value; this.children = []; }
  setAttribute(key: string, value: string) { this.attributes[key] = String(value); }
  removeAttribute(key: string) { delete this.attributes[key]; }
  appendChild(child: Node) { child.parentNode = this; this.children.push(child); }
  insertBefore(child: Node, before: Node) { child.parentNode = this; this.children.splice(this.children.indexOf(before), 0, child); }
  removeChild(child: Node) { this.children.splice(this.children.indexOf(child), 1); }
  addEventListener(type: string, listener: (event: object) => void) { if (type === "click") clicks.push(listener); }
  click() { flushSync(() => clicks.forEach(listener => listener({ type: "click", target: this, button: 0 }))); }
  find(name: string): Node[] {
   return [...(this.attributes.class?.split(" ").includes(name) ? [this] : []), ...this.children.flatMap(child => child.find(name))];
  }
 }
 const doc = {
  nodeType: 9, addEventListener() {}, createElement: (tag: string): Node => new Node(tag.toUpperCase()),
  createElementNS: (_ns: string, tag: string): Node => new Node(tag),
  createTextNode: (text: string): Node => Object.assign(new Node("#text", 3), { nodeValue: text }),
 };
 vi.stubGlobal("document", doc);
 vi.stubGlobal("window", { document: doc, HTMLIFrameElement: class {} });
 const root = new Node("DIV"), element = root as unknown as HTMLElement;
 const onTurnHistory = vi.fn(), readMessageChunk = vi.fn(async () => ({ text: "full result" }));
 function render(messages: TranscriptMessage[], options: { partial?: boolean; loading?: boolean; expanded?: boolean; active?: boolean; legacy?: boolean } = {}) {
  const groups = groupHistoryTurns(messages, [{ turnId: "history", liveTurnId: "live", request: { id: "prompt", role: "user", text: "Review" },
   partialBefore: options.partial ?? true, partialAfter: false, steps: 4, durationMs: 67000, toolActions: options.legacy ? undefined : ["read", "run"] }]);
  renderTranscript(element, {
   sessionKey: "session", groups: groups.map(group => ({ ...group, metrics: { steps: 0, durationMs: 0 } })),
   turnState: { active: !!options.active, startedAt: 1, endedAt: 0 }, expandTools: !!options.expanded,
   hasMoreHistory: options.partial ?? true, loadingHistory: !!options.loading, onTurnHistory, readMessageChunk,
   displayText: message => message.text || "", modelLabel: () => "", timestamp: () => null,
   toolAction: name => name || "", toolLabel: action => action === "read" ? "已读取文件" : "已运行命令",
   onSource() {}, onHistory() {}, onSideAsk() {},
  });
 }
 return { root, render, onTurnHistory, readMessageChunk, dispose: () => clearTranscript(element) };
}
afterEach(async () => {
 // Let React's scheduled post-commit work finish before removing the DOM.
 await new Promise<void>(resolve => setImmediate(resolve));
 vi.unstubAllGlobals();
});

const answer = { id: "answer", turnId: "live", role: "assistant", text: "Conclusion" };
const command = { id: "command", turnId: "live", role: "tool", toolName: "Bash", toolArgs: { command: "check" }, toolResult: "passed", displayTruncated: true };

it("opens a final-only history page, keeps the same summary and expanded tool through earlier pages", () => {
 const { root, render, onTurnHistory, readMessageChunk, dispose } = transcriptRoot();
 try {
  render([answer]);
  const [summary] = root.find("tool-activity-header");
  expect(summary.textContent).toContain("4 个步骤");
  expect(summary.textContent).toContain("用时1分7秒");
  expect(root.find("turn-history-actions")).toHaveLength(0);
  expect(summary.textContent).not.toContain("已读取文件");
  expect(summary.attributes["aria-expanded"]).toBe("false");
  expect(root.textContent).toContain("Conclusion");
  expect(onTurnHistory).not.toHaveBeenCalled();
  summary.click();
  expect(onTurnHistory.mock.calls).toEqual([["history"]]);
  render([answer], { loading: true });
  expect(summary.textContent).not.toContain("已读取文件");
  expect(root.find("turn-history-actions")[0].textContent).toBe("已读取文件、已运行命令");
  expect(root.find("history-spinner")).toHaveLength(1);
  expect(root.find("history-header")[0].textContent).toBe("");
  render([command, answer]);
  expect(root.find("history-spinner")).toHaveLength(0);
  expect(summary.attributes["aria-expanded"]).toBe("true");
  root.find("tool-row-header")[0].click();
  expect(root.textContent).toContain("passed");
  const read = { id: "read", turnId: "live", role: "tool", toolName: "Read", toolArgs: { path: "file.ts" } };
  render([read, { id: "progress", role: "assistant", turnId: "live", text: "Next" }, { ...read, id: "repeat" }, command, answer], { partial: false });
  expect(root.find("tool-activity-header")).toHaveLength(1);
  expect(root.find("tool-activity-header")[0]).toBe(summary);
  expect(root.textContent).toMatch(/file\.ts.*Next.*file\.ts.*check.*passed.*Conclusion/s);
  expect(readMessageChunk).not.toHaveBeenCalled();
  summary.click();
  expect(root.find("turn-history-actions")).toHaveLength(0);
  expect(root.textContent).toContain("Conclusion");
  summary.click();
  expect(onTurnHistory.mock.calls).toEqual([["history"]]);
 } finally { dispose(); }
});

it("does not page on default expansion or replace the active tool with settled history", () => {
 const { root, render, onTurnHistory, dispose } = transcriptRoot();
 try {
  render([command, answer], { expanded: true });
  expect(root.find("tool-row-header")).toHaveLength(1);
  render([{ ...command, toolStatus: "running" }], { active: true });
  expect(root.textContent).toContain("正在运行命令");
  expect(root.textContent).not.toContain("已读取文件");
  expect(onTurnHistory).not.toHaveBeenCalled();
 } finally { dispose(); }
});

it("falls back to loaded top-level categories on older hosts without inventing earlier tools", () => {
 const { root, render, onTurnHistory, dispose } = transcriptRoot();
 try {
  render([{ ...command, id: "child", parentToolCallId: "task", toolName: "Read" }, command, answer], { legacy: true });
  const [summary] = root.find("tool-activity-header");
  expect(summary.textContent).not.toContain("已运行命令");
  expect(summary.textContent).not.toContain("已读取文件");
  summary.click();
  expect(root.find("turn-history-actions")[0].textContent).toBe("已运行命令");
  expect(onTurnHistory.mock.calls).toEqual([["history"]]);
  expect(root.find("tool-row-header")).toHaveLength(1);
 } finally { dispose(); }
});

it("keeps a progress reply before a trailing tool when there is no conclusion", () => {
 const { root, render, dispose } = transcriptRoot();
 try {
  render([{ ...answer, text: "Checking" }, command], { expanded: true });
  expect(root.textContent).toMatch(/Checking.*check/s);
 } finally { dispose(); }
});

it("offers a first tap to fetch missing steps even when tools normally open by default", () => {
 const { root, render, onTurnHistory, dispose } = transcriptRoot();
 try {
  render([answer], { expanded: true });
  expect(onTurnHistory).not.toHaveBeenCalled();
  root.find("tool-activity-header")[0].click();
  expect(onTurnHistory.mock.calls).toEqual([["history"]]);
 } finally { dispose(); }
});
