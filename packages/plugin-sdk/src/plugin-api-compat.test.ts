import { expectTypeOf, test } from "vitest";
import type { PluginAppearance, PluginHostApi, PluginModelContextHook, PluginModelContextInput, PluginModule, PluginNetFetchInput, PluginRevealViewInput } from "./index.js";

test("upstream compatibility fields preserve existing SDK contracts", () => {
  expectTypeOf<PluginModule["onModelContext"]>().toEqualTypeOf<PluginModelContextHook | undefined>();
  expectTypeOf<PluginAppearance["fontScale"]>().toEqualTypeOf<number | undefined>();
  expectTypeOf<PluginNetFetchInput["maxResponseBytes"]>().toEqualTypeOf<number | undefined>();
  const hook: PluginModelContextHook = async (input, { signal }) => {
    if (signal.aborted) return;
    return { text: input.sessionId };
  };
  const plugin: PluginModule = { onModelContext: hook };
  const appearance: PluginAppearance = { theme: "system", base: "system", locale: "en", pluginTheme: null, fontScale: 1, typography: { fontFamily: null, fontScale: 1 } };
  const input: PluginNetFetchInput = { url: "https://example.com", maxBytes: 10, maxResponseBytes: 5 };
  expectTypeOf(plugin).toMatchTypeOf<PluginModule>();
  expectTypeOf(appearance).toMatchTypeOf<PluginAppearance>();
  expectTypeOf(input).toMatchTypeOf<PluginNetFetchInput>();
});

test("model context hooks accept synchronous and asynchronous results without changing inputs", () => {
  expectTypeOf<Parameters<PluginModelContextHook>>().toEqualTypeOf<[
    input: PluginModelContextInput,
    context: { signal: AbortSignal },
  ]>();
  const plugins = [
    { onModelContext: (input, { signal }) => ({ text: signal.aborted ? "" : input.sessionId }) },
    { onModelContext: () => {} },
    { onModelContext: async (input, { signal }) => ({ text: signal.aborted ? "" : input.turnId }) },
    { onModelContext: async () => {} },
  ] satisfies PluginModule[];
  expectTypeOf(plugins).toMatchTypeOf<PluginModule[]>();
});

test("a plugin may reveal its sole view without arguments or target an active session", () => {
  expectTypeOf<PluginHostApi["ui"]["revealView"]>().toEqualTypeOf<(input?: PluginRevealViewInput) => Promise<void>>();
  expectTypeOf<PluginRevealViewInput>().toEqualTypeOf<{
    readonly viewId?: string;
    readonly location?: string;
    readonly sessionId?: string;
  }>();
});
