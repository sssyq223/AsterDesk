import { expectTypeOf, test } from "vitest";
import type { PluginAppearance, PluginModelContextHook, PluginModule, PluginNetFetchInput } from "./index.js";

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
