import { afterEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { AgentContext, AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { BrowserReplSandbox } from "./sandbox.js";
import { BROWSER_PLUGIN_TOOL_NAME, createBrowserReplTool, type BrowserReplBindings } from "./tool.js";

const sandboxes: BrowserReplSandbox[] = [];
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
function reply(value: unknown): AgentToolResult<unknown> {
  return { content: [{ type: "text", text: JSON.stringify(value) }], details: {} };
}
function output(result: AgentToolResult<unknown>) {
  return result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
}
function fixture(execute?: AgentTool["execute"]) {
  const sandbox = new BrowserReplSandbox();
  sandboxes.push(sandbox);
  const native = vi.fn<AgentTool["execute"]>(execute ?? (async () => reply({ ok: true, page: { uid: "name-1" } })));
  const before = vi.fn<BrowserReplBindings["before"]>(async () => undefined);
  const after = vi.fn<BrowserReplBindings["after"]>(async () => undefined);
  const onFailure = vi.fn<NonNullable<BrowserReplBindings["onFailure"]>>();
  const parameters = Type.Union([
    Type.Object({ action: Type.Literal("tabs"), title: Type.Optional(Type.String()) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal("selectTab"), tabId: Type.String({ minLength: 1 }), title: Type.Optional(Type.String()) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal("snapshot"), title: Type.Optional(Type.String()) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal("fill"), uid: Type.String(), text: Type.String(), title: Type.Optional(Type.String()) }, { additionalProperties: false }),
    Type.Object({ action: Type.Literal("cdp"), method: Type.String(), params: Type.Optional(Type.Record(Type.String(), Type.Unknown())), title: Type.Optional(Type.String()) }, { additionalProperties: false }),
  ]);
  const browser: AgentTool = { name: BROWSER_PLUGIN_TOOL_NAME, label: "Browser", description: "Offline Browser edge", parameters, execute: native };
  const state = { allowed: true, browser: browser as AgentTool | undefined, context: { messages: [{ role: "system", content: "current turn", timestamp: 0 }], tools: [browser] } as AgentContext };
  const bindings: BrowserReplBindings = {
    sandbox, browser: () => state.browser, allowed: () => state.allowed, context: () => state.context,
    model: () => ({ api: "openai-responses", provider: "openai", id: "offline", name: "Offline", baseUrl: "http://offline.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 }),
    before, after, onFailure,
  };
  const tool = createBrowserReplTool(bindings);
  const run = (code: string, signal?: AbortSignal, id = "cell-1", title?: string) => tool.execute(id, { code, ...(title ? { title } : {}) }, signal);
  return { sandbox, native, before, after, onFailure, browser, state, bindings, tool, run };
}
afterEach(async () => { await Promise.all(sandboxes.splice(0).map(sandbox => sandbox.dispose())); });

describe("BrowserREPL nested Browser boundary with real QuickJS", () => {
  it("lists, selects by title/URL and inspects the same target across cells with current hooks", async () => {
    let selected = "";
    const tabs = [
      { tabId: "tab-a", title: "Inbox", url: "https://mail.test", active: true, selected: false, available: true },
      { tabId: "tab-b", title: "Invoice", url: "https://billing.test/invoice", active: false, selected: false, available: true },
    ];
    const f = fixture(async (_id, input) => {
      const args = input as Record<string, unknown>;
      if (args.action === "tabs") return reply({ ok: true, tabs });
      if (args.action === "selectTab") {
        selected = args.tabId as string;
        return reply({ ok: true, state: { tabId: selected } });
      }
      return reply({ ok: true, page: { tabId: selected, title: "Invoice" } });
    });
    const result = await f.run('const choices = (await tab.tabs()).tabs; const target = choices.find(t => t.title === "Invoice" && t.url === "https://billing.test/invoice" && t.available); await tab.select(target.tabId); (await tab.snapshot()).page;');
    expect(result.details, output(result)).toMatchObject({ status: "completed", calls: [{ action: "tabs", status: "ok" }, { action: "selectTab", status: "ok" }, { action: "snapshot", status: "ok" }] });
    expect(output(result)).toContain('"tabId":"tab-b"');
    expect(f.native.mock.calls.map(([, args]) => args)).toEqual([{ action: "tabs" }, { action: "selectTab", tabId: "tab-b" }, { action: "snapshot" }]);
    expect(f.before).toHaveBeenCalledWith(expect.objectContaining({ args: { action: "selectTab", tabId: "tab-b" }, context: f.state.context }));
    expect(output(await f.run('(await tab.snapshot()).page;', undefined, "next"))).toContain('"tabId":"tab-b"');
  });

  it("rejects a tabId changed by argument preparation before hooks or execution", async () => {
    const f = fixture();
    f.browser.prepareArguments = args => ({ ...(args as Record<string, unknown>), tabId: "other-tab" });
    const result = await f.run('await tab.select("tab-a");');
    expect(result.details).toMatchObject({ status: "failed", calls: [{ error: expect.stringContaining("tabId changed") }] });
    expect(f.before).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
  });

  it("describes list/select without a mandatory toolbar handoff or external fallback", () => {
    const { tool } = fixture();
    expect(tool.description).toContain("tab.tabs()");
    expect(tool.description).toContain("tab.select(tabId)");
    expect(tool.description).toContain("ask the user if ambiguous");
    expect(tool.description).toContain("Do not automatically navigate or reload");
    expect(tool.description).not.toMatch(/needs the user to click|handoff button/);
  });
  it("returns parsed payloads through the inspect/fill user path with preparation and current hooks", async () => {
    const f = fixture();
    f.browser.prepareArguments = (args) => {
      const value = args as Record<string, unknown>;
      return value.action === "fill" ? { ...value, text: String(value.text).trim() } : value;
    };
    f.after.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify({ ok: true, page: { uid: "fresh-2" }, error: null }) }] });
    const result = await f.run('let page = await tab.snapshot(); await tab.fill({uid:page.page.uid,text:" Ada "}); page;', undefined, "inspect", "Inspect form");
    expect(result.details, output(result)).toMatchObject({ status: "completed", calls: [{ id: "inspect/browser/1", action: "snapshot", status: "ok" }, { id: "inspect/browser/2", action: "fill", status: "ok" }] });
    expect(output(result)).toContain('{"ok":true,"page":{"uid":"fresh-2"},"error":null}');
    expect(f.native.mock.calls[1]).toEqual(["inspect/browser/2", { action: "fill", uid: "fresh-2", text: "Ada", title: "Inspect form" }, expect.any(AbortSignal)]);
    expect(f.before).toHaveBeenLastCalledWith(expect.objectContaining({ args: { action: "fill", uid: "fresh-2", text: "Ada", title: "Inspect form" }, context: f.state.context,
      toolCall: expect.objectContaining({ id: "inspect/browser/2", name: BROWSER_PLUGIN_TOOL_NAME }),
      assistantMessage: expect.objectContaining({ role: "assistant", stopReason: "toolUse", model: "offline" }) }));
    expect(f.after).toHaveBeenCalledWith(expect.objectContaining({ isError: false, result: reply({ ok: true, page: { uid: "name-1" } }) }));
  });

  it("blocks a before-hook denial before Browser execution", async () => {
    const f = fixture();
    f.before.mockResolvedValue({ block: true, reason: "permission denied", terminate: true });
    const result = await f.run("await tab.snapshot();");
    expect(result).toMatchObject({ isError: true, terminate: true, details: { status: "failed", calls: [{ status: "error", error: "permission denied" }] } });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.after).not.toHaveBeenCalled();
    expect(f.onFailure).toHaveBeenCalledWith("cell-1");
  });

  it("keeps an after-hook denial and termination even when the script catches it", async () => {
    const f = fixture();
    f.after.mockResolvedValue({ isError: true, terminate: true, content: [{ type: "text", text: "result denied" }] });
    const result = await f.run('try { await tab.snapshot(); } catch(e) { text(e.message); } try { await tab.snapshot(); } catch(e) { text(e.message); }');
    expect(output(result)).toContain("result denied");
    expect(result).toMatchObject({ terminate: true, details: { calls: [{ status: "error" }, { status: "error" }] } });
    expect(f.native).toHaveBeenCalledTimes(1);
    expect(f.after).toHaveBeenCalledTimes(1);
  });

  it.each(['await tab.fill({uid:"a"});', 'await tab.fill({uid:{},text:"value"});', 'await tab.fill({uid:"a",text:{}});'])("validates Browser schema before hooks or execution: %s", async (code) => {
    const f = fixture();
    const result = await f.run(code);
    expect(result.details).toMatchObject({ status: "failed", calls: [{ status: "error" }] });
    expect(f.before).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
    expect(f.after).not.toHaveBeenCalled();
  });

  it.each(["mode", "disabled", "replacement"])("rechecks %s while the before hook is pending", async (change) => {
    const f = fixture();
    const entered = gate(), release = gate();
    f.before.mockImplementation(async () => { entered.resolve(); await release.promise; return undefined; });
    const running = f.run("await tab.snapshot();");
    try {
      await entered.promise;
      if (change === "mode") f.state.allowed = false;
      else f.state.browser = change === "disabled" ? undefined : { ...f.browser };
    } finally { release.resolve(); }
    expect((await running).details).toMatchObject({ status: "failed", calls: [{ status: "error", error: expect.stringContaining("access changed") }] });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.after).not.toHaveBeenCalled();
  });

  it("does not execute Browser or after hooks when cancelled during a before hook", async () => {
    const f = fixture();
    const entered = gate(), release = gate();
    const controller = new AbortController();
    f.before.mockImplementation(async () => { entered.resolve(); await release.promise; return undefined; });
    const running = f.run("await tab.snapshot();", controller.signal);
    try { await entered.promise; controller.abort(); }
    finally { release.resolve(); }
    expect(await running).toMatchObject({ isError: true, details: { status: "failed", reset: true, calls: [{ status: "cancelled" }] } });
    expect(f.native).not.toHaveBeenCalled();
    expect(f.after).not.toHaveBeenCalled();
  });

  it("does not start an after hook under an aborted native signal", async () => {
    const started = gate(), aborted = gate(), release = gate();
    const f = fixture(async (_id, _args, signal) => {
      signal?.addEventListener("abort", () => { aborted.resolve(); }, { once: true });
      started.resolve();
      await release.promise;
      expect(signal?.aborted).toBe(true);
      return reply({ ok: true });
    });
    const controller = new AbortController();
    const running = f.run("await tab.snapshot();", controller.signal);
    try { await started.promise; controller.abort(); await aborted.promise; }
    finally { release.resolve(); }
    expect((await running).details).toMatchObject({ status: "failed", calls: [{ status: "cancelled" }] });
    expect(f.after).not.toHaveBeenCalled();
  });

  it.each(["throw", "isError", "json"])("maps host %s errors while preserving original hook result", async (kind) => {
    const payload = { ok: false, error: { code: "TOOL_DENIED", message: "permission denied" } };
    const hostResult = kind === "json" ? reply(payload) : { ...reply({ error: payload.error }), ...(kind === "isError" ? { isError: true } : {}) };
    const f = fixture(async () => { if (kind === "throw") throw new Error("TOOL_DENIED: permission denied"); return hostResult; });
    const result = await f.run("await tab.snapshot();");
    expect(result).toMatchObject({ isError: true, details: { status: "failed", calls: [{ status: "error" }] } });
    expect(output(result)).toContain("TOOL_DENIED");
    const expected: unknown = kind === "throw" ? { content: [{ type: "text", text: "TOOL_DENIED: permission denied" }], details: {} } : hostResult;
    expect(f.after).toHaveBeenCalledWith(expect.objectContaining({ isError: kind !== "json", result: expected }));
  });

  it("allows after hooks to replace a failed result and clear its error flag", async () => {
    const hostResult = { ...reply({ ok: false, error: { code: "DENIED" } }), isError: true };
    const f = fixture(async () => hostResult);
    f.after.mockResolvedValue({ isError: false, content: [{ type: "text", text: '{"ok":true,"recovered":true}' }] });
    const result = await f.run("(await tab.snapshot()).recovered;");
    expect(result.details, output(result)).toMatchObject({ status: "completed", calls: [{ status: "ok" }] });
    expect(output(result)).toContain("true");
    expect(f.after).toHaveBeenCalledWith(expect.objectContaining({ result: hostResult, isError: true }));
  });

  it("honors after-hook terminate=false as an override of the native hint", async () => {
    const f = fixture(async () => ({ ...reply({ ok: true }), terminate: true }));
    f.after.mockResolvedValue({ terminate: false });
    const result = await f.run("await tab.snapshot(); await tab.snapshot();");
    expect(result).toMatchObject({ details: { status: "completed", calls: [{ status: "ok" }, { status: "ok" }] } });
    expect(result.terminate).not.toBe(true);
    expect(f.native).toHaveBeenCalledTimes(2);
  });

  it("uses current hooks, tool, context, title and invocation for saved functions in the next cell", async () => {
    const f = fixture();
    const initial = await f.run("const savedTab = tab; function inspect(){ return savedTab.snapshot(); } await inspect();", undefined, "old", "Old title");
    expect(initial.details.status, output(initial)).toBe("completed");
    const before = vi.fn<BrowserReplBindings["before"]>(async () => undefined);
    const after = vi.fn<BrowserReplBindings["after"]>(async () => ({ content: [{ type: "text", text: '{"ok":true,"turn":"new"}' }] }));
    const native = vi.fn<AgentTool["execute"]>(async () => reply({ ok: true }));
    f.bindings.before = before;
    f.bindings.after = after;
    f.state.browser = { ...f.browser, execute: native };
    f.state.context = { messages: [{ role: "system", content: "next turn", timestamp: 0 }], tools: [f.state.browser] };
    const controller = new AbortController();
    const result = await f.run("(await inspect()).turn;", controller.signal, "new", "New title");
    expect(output(result)).toContain('"new"');
    expect(result.details, output(result)).toMatchObject({ status: "completed", calls: [{ id: "new/browser/1", status: "ok" }] });
    expect(before).toHaveBeenCalledWith(expect.objectContaining({ context: f.state.context, args: { action: "snapshot", title: "New title" }, toolCall: expect.objectContaining({ id: "new/browser/1" }) }));
    expect(after).toHaveBeenCalledWith(expect.objectContaining({ context: f.state.context, isError: false }));
    expect(native).toHaveBeenCalledWith("new/browser/1", { action: "snapshot", title: "New title" }, expect.any(AbortSignal));
    expect(f.before).toHaveBeenCalledTimes(1);
    expect(f.after).toHaveBeenCalledTimes(1);
    expect(f.native).toHaveBeenCalledTimes(1);
    before.mockResolvedValue({ block: true, reason: "new approval denied" });
    expect(output(await f.run("await inspect();", undefined, "denied"))).toContain("new approval denied");
    expect(native).toHaveBeenCalledTimes(1);
  });

  it("resets JavaScript without Browser execution or hooks", async () => {
    const f = fixture();
    const initial = await f.run("let retained = 7; function inspect(){return tab.snapshot();}");
    expect(initial.details.status, output(initial)).toBe("completed");
    expect(f.sandbox.retained).toBe(true);
    expect(await f.tool.execute("reset", { action: "reset" })).toMatchObject({ details: { status: "completed", reset: true, calls: [] } });
    expect(f.sandbox.retained).toBe(false);
    expect(output(await f.run("[typeof retained, typeof inspect];"))).toContain('["undefined","undefined"]');
    expect(f.native).not.toHaveBeenCalled();
    expect(f.before).not.toHaveBeenCalled();
    expect(f.after).not.toHaveBeenCalled();
  });

  it.each([
    'await tab.fill({uid:"a",text:"b",sessionId:"other"});',
    'await tab.fill({uid:"a",text:"b",targetId:"other"});',
    'await tab.fill({uid:"a",text:"b",turnId:"other"});',
    'await tab.cdp({method:"DOM.getDocument",params:{sessionId:"other"}});',
    'await tab.cdp({method:"DOM.getDocument",params:{nested:{targetId:"other"}}});',
    'await tab.cdp({method:"DOM.getDocument",params:{tabId:"other"}});',
    'await tab.fill({uid:"a",text:"b",tabId:"other"});',
  ])("rejects selected session/target overrides: %s", async (code) => {
    const f = fixture();
    expect((await f.run(code)).details.status).toBe("failed");
    expect(f.before).not.toHaveBeenCalled();
    expect(f.native).not.toHaveBeenCalled();
    expect(f.after).not.toHaveBeenCalled();
  });
});
