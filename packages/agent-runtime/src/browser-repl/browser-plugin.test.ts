import { toolArguments } from "../agent-messages.js";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { TSchema } from "typebox";

type BrowserTool = {
  name: string; description: string; planSafeActions: string[]; schema: TSchema;
  execute(args: Record<string, unknown>): Promise<Record<string, unknown>>;
};
async function fixture() {
  const source = await readFile(new URL("../../../../apps/desktop/resources/plugins/pi.browser/main.js", import.meta.url), "utf8");
  const tabs = [
    { tabId: "tab-a", title: "Inbox", url: "https://mail.test", active: true, selected: false, available: true },
    { tabId: "opaque:tab-b", title: "Invoice", url: "https://billing.test/invoice", active: false, selected: false, available: true },
  ];
  let selected: (typeof tabs)[number] | undefined;
  const browser = {
    automation: vi.fn(async (input: Record<string, unknown>) => ({ downloadId: "one", operation: input.operation })),
    listTabs: vi.fn(async () => tabs),
    selectTab: vi.fn(async (tabId: string) => {
      const tab = tabs.find(tab => tab.tabId === tabId && tab.available);
      if (!tab) throw new Error("Tab unavailable");
      selected = tab;
      return { ...tab, selected: true };
    }),
    getState: vi.fn(async () => selected),
    snapshot: vi.fn(async () => {
      if (!selected) throw new Error("No selected tab");
      return { snapshot: `Page: ${selected.title}` };
    }),
    navigate: vi.fn(async () => { throw new Error("Unexpected navigation"); }),
  };
  const registered: BrowserTool[] = [];
  await runInNewContext(source.replaceAll("export async function", "async function") + "\nonLoad();", {
    pi: { browser, agent: { registerTool: async (tool: BrowserTool) => { registered.push(tool); } } },
  });
  const tool = registered[0];
  if (!tool) throw new Error("Browser tool not registered");
  const schemaTool: AgentTool = {
    name: tool.name, label: tool.name, description: tool.description, parameters: tool.schema,
    execute: async () => ({ content: [], details: {} }),
  };
  const validate = (args: Record<string, unknown>) => validateToolArguments(schemaTool, { type: "toolCall", id: "test", name: tool.name, arguments: toolArguments(args) });
  return { tool, browser, tabs, validate };
}

describe("bundled Browser tab selection tool", () => {
  it("keeps chords and download tracking agent-only through the public schema", async () => {
    const { tool, browser, validate } = await fixture();
    expect(tool.planSafeActions).not.toContain("download");
    expect(tool.planSafeActions).not.toContain("press");
    const key = { action: "press", key: "a", ctrl: true, shift: true, repeat: 2, snapshotAfter: false };
    await tool.execute(validate(key));
    expect(browser.automation).toHaveBeenCalledWith(key);
    const start = await tool.execute(validate({ action: "download", uid: "link" }));
    expect(start.result).toMatchObject({ downloadId: "one" });
    const status = { action: "download", operation: "wait", downloadId: "one", timeoutMs: 100 };
    await tool.execute(validate(status));
    expect(browser.automation).toHaveBeenCalledWith(expect.objectContaining(status));
  });

  it("lists, selects an exact title/URL match and reads without navigating or reloading", async () => {
    const { tool, browser, validate } = await fixture();
    expect(validate({ action: "tabs" })).toEqual({ action: "tabs" });
    const listed = await tool.execute({ action: "tabs" });
    expect(listed).toMatchObject({ ok: true, action: "tabs", tabs: [expect.objectContaining({ active: true, selected: false, available: true }), expect.objectContaining({ tabId: "opaque:tab-b" })] });
    expect(browser.getState).not.toHaveBeenCalled();
    const args = { action: "selectTab", tabId: "opaque:tab-b" };
    expect(validate(args)).toEqual(args);
    expect(await tool.execute(args)).toMatchObject({ ok: true, action: "selectTab", state: { tabId: "opaque:tab-b", selected: true }, page: { title: "Invoice", url: "https://billing.test/invoice" } });
    expect(await tool.execute({ action: "snapshot" })).toMatchObject({ snapshot: "Page: Invoice", page: { title: "Invoice" } });
    expect(browser.selectTab).toHaveBeenCalledWith("opaque:tab-b");
    expect(browser.navigate).not.toHaveBeenCalled();
  });

  it.each([undefined, null, 42, {}, [], "", " ", " tab-a", "tab-a "])("rejects invalid selection IDs without coercion: %j", async tabId => {
    const { tool, browser } = await fixture();
    await expect(tool.execute({ action: "selectTab", tabId })).rejects.toThrow("exact non-empty tabId");
    expect(browser.selectTab).not.toHaveBeenCalled();
    expect(browser.navigate).not.toHaveBeenCalled();
  });

  it("rejects tabId on other actions and surfaces unavailable targets without fallback", async () => {
    const { tool, browser, tabs } = await fixture();
    await expect(tool.execute({ action: "snapshot", tabId: "tab-a" })).rejects.toThrow("only allowed for selectTab");
    await expect(tool.execute({ action: "selectTab", tabId: "missing" })).rejects.toThrow("Tab unavailable");
    tabs[0]!.available = false;
    await expect(tool.execute({ action: "selectTab", tabId: "tab-a" })).rejects.toThrow("Tab unavailable");
    expect(browser.snapshot).not.toHaveBeenCalled();
    expect(browser.navigate).not.toHaveBeenCalled();
  });

  it("exposes additive plan-safe actions and list/select guidance without mandatory handoff", async () => {
    const { tool, validate } = await fixture();
    expect(tool.planSafeActions).toEqual(expect.arrayContaining(["tabs", "selectTab", "navigate", "snapshot", "screenshot", "console"]));
    expect(() => validate({ action: "selectTab", tabId: " padded " })).toThrow();
    expect(tool.description).toContain("entire task is a single step");
    expect(tool.description).toContain("stay in BrowserREPL");
    expect(tool.description).toContain("start with tabs");
    expect(tool.description).toContain("title and URL");
    expect(tool.description).toContain("selectTab with its exact tabId");
    expect(tool.description).toContain("ask the user if ambiguous");
    expect(tool.description).toContain("do not automatically navigate or reload");
    expect(tool.description).not.toMatch(/click the handoff button|Start with navigate/);
  });
});
