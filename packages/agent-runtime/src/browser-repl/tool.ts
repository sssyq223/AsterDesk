import type { AgentContext, AgentTool, AgentToolCall, AgentToolResult, BeforeToolCallContext, BeforeToolCallResult, AfterToolCallContext, AfterToolCallResult } from "@earendil-works/pi-agent-core";
import { validateToolArguments, type Api, type Model, type AssistantMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { browserBatchGuidance } from "../tool-guidance.js";
import type { BrowserReplSandbox } from "./sandbox.js";
import { validateBrowserTabSelection } from "./tab-selection.js";

export const BROWSER_REPL_TOOL_NAME = "BrowserREPL";
export const BROWSER_PLUGIN_TOOL_NAME = "plugin_pi_browser_Browser";
const ACTIONS = new Set(["tabs", "selectTab", "navigate", "snapshot", "click", "fill", "evaluate", "console", "cdp", "capabilities", "wait", "mouse", "hover", "press", "download", "viewport"]);
const schema = Type.Object({
  action: Type.Optional(Type.Union([Type.Literal("run"), Type.Literal("reset")])),
  code: Type.Optional(Type.String({ maxLength: 32768, description: "Global JavaScript script with top-level await. Variables and functions persist across calls. No top-level return; the last expression is the result." })),
  title: Type.Optional(Type.String({ maxLength: 120, description: "Short purpose in the user's language, without secrets or unverified success claims." })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 120000 })),
}, { additionalProperties: false });

type CallRecord = { id: string; action: string; status: "running" | "ok" | "error" | "cancelled"; error?: string };
export type BrowserReplDetails = { status: "completed" | "failed"; reset: boolean; calls: CallRecord[] };
export type BrowserReplBindings = {
  sandbox: BrowserReplSandbox;
  browser(): AgentTool | undefined;
  allowed(): boolean;
  context(): AgentContext;
  model(): Model<Api>;
  before(context: BeforeToolCallContext): Promise<BeforeToolCallResult | undefined>;
  after(context: AfterToolCallContext): Promise<AfterToolCallResult | undefined>;
  onFailure?(id: string): void;
};

function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
function record(value: unknown): value is Record<string, unknown> { return typeof value === "object" && value !== null && !Array.isArray(value); }

/** Persistent state never includes a Host capability: each action uses this call's bindings. */
export function createBrowserReplTool(bindings: BrowserReplBindings): AgentTool<typeof schema, BrowserReplDetails> {
  return {
    name: BROWSER_REPL_TOOL_NAME,
    label: BROWSER_REPL_TOOL_NAME,
    description: [
      "BrowserREPL: use for multi-step tasks, loops, retained state or coordinate mouse (tab.mouse). Batch known steps, wait and verify in one script. Use ToolSearch to activate; keep standalone single-step browsing on Browser. Do not use evaluate, DOM mutations or app-internal hooks to bypass available UI click/fill/mouse actions; use evaluate only for state snapshot/console cannot show. Persistent browser-only QuickJS REPL for this conversation. For an already-open page, first await tab.tabs(), identify the available tab by title and URL, then await tab.select(tabId) with its exact returned ID; ask the user if ambiguous. Once selected, keep that target. Do not automatically navigate or reload an already-open page, switch targets if unavailable, or substitute Playwright/Edge or desktop tools for a built-in browser request. No toolbar button is required.",
      browserBatchGuidance,
      "Use a current snapshot UID and a new success condition. Example: `{ await tab.click({uid:'send-1',snapshotAfter:false}); await tab.wait({text:'Message sent',timeoutMs:10000}); text(await tab.snapshot()); }`",
      "Global tab is this conversation's browser proxy, not a Playwright page. Methods: tabs() lists this conversation's tabs (tabId, title, url, active, selected, available); select(tabId) binds an existing tab without navigation or reload. Other methods take Browser argument objects: navigate({url,path}), snapshot(), click({uid}), fill({uid,text}), evaluate({expression}), console({limit}), capabilities(), wait({selector,text,url,state,timeoutMs}), hover({uid}), press({key,shift,ctrl,alt,meta,repeat}), download({uid}) for a direct download link with user Save As, then download({operation,downloadId}) with status/wait/cancel and the returned result.downloadId, viewport({...}), cdp({method,params}). Results are structured Browser results. Current snapshot uids expire when refreshed; inspect new snapshots, never invent selectors as uids.",
      "Variables, functions and closures persist between run calls. Top-level await, conditions and loops work; use the last expression or text(value)/console.log(value) for output, not top-level return. No Node, filesystem, network, import, timers or other tools. Await every browser call. Each action keeps current Host permissions, hooks, validation and cancellation; retained tab/functions do not retain approval.",
      "For canvas or coordinate input, use await tab.mouse.move(x,y), click(x,y), drag(x,y,toX,toY,steps=8), or scroll(x,y,deltaY,deltaX=0) on tab.mouse. Viewport CSS pixels, left button, 1-32 drag steps, positive deltaY scrolls down. Prefer snapshot UIDs where available. Check tab.capabilities() for pointer (native) or syntheticPointer (untrusted DOM gestures). When trusted:false, verify page results; native hover and drag defaults are not guaranteed.",
      'Example: text(await tab.tabs()); After identifying the intended tab by title/URL: await tab.select("returned-tab-id"); let page = await tab.snapshot(); text(page);',
      "action=reset clears JavaScript bindings only, not browser tabs. Stop, timeout, unawaited work, resource failures, runtime replacement and ten minutes idle discard bindings. Ordinary script errors keep state. Duplicate let/const declarations fail; assign an existing variable or reset. An interrupted mutation is not rolled back: inspect the page before retrying.",
      "Limits: 32 KiB source, 64 MiB heap, 32 browser actions, at most eight pending (executed serially), 64 KiB text output; 60s default/120s maximum deadline. Agent root only. This tool is separate from read-only exec.",
    ].join("\n"),
    parameters: schema,
    executionMode: "sequential",
    execute: async (id, params, signal) => {
      const calls: CallRecord[] = [];
      let terminate = false;
      const failed = (error: string, reset = false): AgentToolResult<BrowserReplDetails> & { isError: boolean } => {
        bindings.onFailure?.(id);
        return { content: [{ type: "text", text: error }], details: { status: "failed", reset, calls }, ...(terminate ? { terminate: true } : {}), isError: true };
      };
      if (!bindings.allowed() || !bindings.browser()) return failed("BrowserREPL is unavailable in this session mode or the Browser plugin is disabled.");
      if (signal?.aborted) return failed("BrowserREPL cancelled before execution.");
      if (params.action === "reset") {
        if (params.code !== undefined) return failed("reset does not accept code.");
        try { await bindings.sandbox.reset(); }
        catch (error) { return failed(message(error)); }
        return { content: [{ type: "text", text: "JavaScript bindings cleared. Browser tabs were not changed." }], details: { status: "completed", reset: true, calls } };
      }
      if (params.action !== undefined && params.action !== "run") return failed("Use action run or reset.");
      if (typeof params.code !== "string" || params.code.length > 32768) return failed("BrowserREPL requires at most 32 KiB of JavaScript source.");
      if (params.timeoutMs !== undefined && (!Number.isInteger(params.timeoutMs) || params.timeoutMs < 1 || params.timeoutMs > 120000)) return failed("timeoutMs must be between 1 and 120000.");
      const call = async (raw: Record<string, unknown>, nestedSignal: AbortSignal): Promise<unknown> => {
        const action = typeof raw.action === "string" ? raw.action : "";
        const entry: CallRecord = { id: `${id}/browser/${calls.length + 1}`, action, status: "running" };
        calls.push(entry);
        try {
          nestedSignal.throwIfAborted();
          if (!ACTIONS.has(action) || ["sessionId", "turnId", "targetId", "webContentsId", "invocationId"].some(key => key in raw)) throw new Error("Unsupported browser action or target override.");
          validateBrowserTabSelection(raw);
          if (terminate || !bindings.allowed()) throw new Error("BrowserREPL browser access has been revoked.");
          const tool = bindings.browser();
          if (!tool || tool.name !== BROWSER_PLUGIN_TOOL_NAME) throw new Error("The Browser plugin is unavailable.");
          const args = { ...raw, ...(params.title ? { title: params.title } : {}) };
          const prepared: unknown = tool.prepareArguments ? tool.prepareArguments(args) : args;
          const toolCall: AgentToolCall = { type: "toolCall", id: entry.id, name: tool.name, arguments: prepared as AgentToolCall["arguments"] };
          const validated: unknown = validateToolArguments(tool, toolCall);
          if (!record(validated)) throw new Error("Invalid Browser arguments.");
          validateBrowserTabSelection(validated);
          if (validated.action !== action || validated.tabId !== raw.tabId) throw new Error("Browser action or tabId changed during preparation.");
          const model = bindings.model();
          const assistantMessage: AssistantMessage = {
            role: "assistant", content: [toolCall], api: model.api, provider: model.provider, model: model.id,
            stopReason: "toolUse", timestamp: Date.now(),
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          };
          const before = await bindings.before({ assistantMessage, toolCall, args: validated, context: bindings.context() });
          if (before?.terminate) terminate = true;
          if (before?.block || terminate) throw new Error(before?.reason ?? "Browser action blocked by extension.");
          nestedSignal.throwIfAborted();
          if (!bindings.allowed() || bindings.browser() !== tool) throw new Error("BrowserREPL browser access changed while awaiting a hook.");
          let result: AgentToolResult<unknown>;
          let isError = false;
          try {
            result = await tool.execute(entry.id, validated, nestedSignal);
            isError = (result as AgentToolResult<unknown> & { isError?: boolean }).isError === true;
          } catch (error) {
            isError = true;
            result = { content: [{ type: "text", text: message(error) }], details: {} };
          }
          nestedSignal.throwIfAborted();
          const after = await bindings.after({ assistantMessage, toolCall, args: validated, result, isError, context: bindings.context() });
          if (after?.terminate ?? result.terminate) terminate = true;
          isError = after?.isError ?? isError;
          const content = after?.content ?? result.content;
          const text = content.filter(block => block.type === "text").map(block => block.text).join("\n");
          nestedSignal.throwIfAborted();
          let value: unknown;
          try { value = JSON.parse(text); } catch { value = { text }; }
          if (isError || (record(value) && value.ok === false)) throw new Error(text || "Browser action failed.");
          entry.status = "ok";
          return value;
        } catch (error) {
          entry.status = nestedSignal.aborted ? "cancelled" : "error";
          entry.error = message(error).slice(0, 1000);
          throw error;
        }
      };
      try {
        const result = await bindings.sandbox.run({ code: params.code, timeoutMs: params.timeoutMs, signal, call });
        const lines = [...result.output];
        if (result.value !== undefined) lines.push(JSON.stringify(result.value));
        if (result.error) lines.push(result.error);
        if (result.reset) lines.push("JavaScript bindings were discarded; browser actions already dispatched were not rolled back. Inspect before retrying.");
        if (!result.ok) bindings.onFailure?.(id);
        const summary = calls.map(item => `${item.action}: ${item.status}${item.error ? ` (${item.error})` : ""}`).join("; ");
        return {
          content: [{ type: "text", text: `${lines.join("\n") || "Script completed without output."}\n\nBrowser actions: ${summary || "none"}` }],
          details: { status: result.ok ? "completed" : "failed", reset: result.reset, calls },
          ...(!result.ok ? { isError: true } : {}), ...(terminate ? { terminate: true } : {}),
        };
      } catch (error) { return failed(message(error)); }
    },
  };
}
