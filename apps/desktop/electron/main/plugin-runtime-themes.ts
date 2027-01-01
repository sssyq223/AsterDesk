import { decodeCssEscapes, maskNonCodeCss, findThemeCssUrlReferences, pluginThemeId, sanitizeThemeCss, THEME_CSS_MAX_BYTES, THEME_ASSET_MAX_BYTES, type PluginThemePreviewInput, type PluginThemeUpsertInput } from "@asterdesk/plugin-sdk";
import { themeRasterMime } from "./plugin-theme-preview-assets";
import type { PluginHostServices, RegisteredPluginTheme } from "./plugin-runtime";

type Registry = {
  pluginId: string;
  themes: Map<string, RegisteredPluginTheme>;
  services(): PluginHostServices;
  localId: RegExp;
  authorize(): void;
  signal(): AbortSignal;
  suspendTrialDeadline?(): (() => void) | undefined;
  asset(target: string): string | null;
  previewAsset(target: string): string | null;
  error(code: string, message: string): Error;
};

/** Keep theme policy and registry operations out of the runtime broker. */
export function runtimeThemes({ pluginId, themes, services: getServices, localId, authorize, signal, suspendTrialDeadline, asset, previewAsset, error }: Registry) {
  function changed(api: string, themeId: string) {
    const services = getServices();
    services.onPluginThemesChanged?.(pluginId);
    services.audit?.({ pluginId, api, ok: true, themeId, ts: Date.now() });
  }
  async function owned<T>(run: (lifetime: AbortSignal) => Promise<T>, cleanup?: () => void): Promise<T> {
    const lifetime = signal();
    lifetime.throwIfAborted();
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => {
        cleanup?.();
        reject(lifetime.reason);
      };
      lifetime.addEventListener("abort", abort, { once: true });
    });
    try {
      const reply = await Promise.race([run(lifetime), cancelled]);
      lifetime.throwIfAborted();
      authorize();
      return reply;
    } finally { lifetime.removeEventListener("abort", abort); }
  }
  return {
    async preview(value: unknown) {
      authorize();
      if (!value || typeof value !== "object" || !("action" in value) || typeof value.action !== "string" || !["render", "components", "inspect", "interact", "hitTest", "dispose", "validate", "capabilities"].includes(value.action)) {
        throw error("INVALID_ARGUMENT", "Unknown preview action");
      }
      const input = value as PluginThemePreviewInput;
      const services = getServices();
      if (!services.previewTheme) throw error("UNSUPPORTED", "Theme preview unavailable");
      const approved = new Set<string>();
      const rawCss = String(input.css ?? ":root{}");
      if (Buffer.byteLength(rawCss) > THEME_CSS_MAX_BYTES) throw error("INVALID_ARGUMENT", "Theme CSS too large");
      if (findThemeCssUrlReferences(maskNonCodeCss(decodeCssEscapes(rawCss))).length > 64) throw error("INVALID_ARGUMENT", "Too many preview images");
      // Sanitation validates and then rewrites. Count every callback so repeated
      // references cannot expand a tiny sheet into unbounded base64 strings.
      let expansion = 0;
      const maxExpandedCss = 8 * 1024 * 1024;
      const result = sanitizeThemeCss(rawCss, THEME_CSS_MAX_BYTES, target => {
        const url = previewAsset(target);
        if (!url) return null;
        expansion += url.length;
        if (expansion > maxExpandedCss * 3) return null;
        approved.add(url);
        return url;
      });
      if (!result.ok) throw error("INVALID_ARGUMENT", result.error);
      if (Buffer.byteLength(result.css) > maxExpandedCss) throw error("INVALID_ARGUMENT", "Expanded theme CSS too large");
      for (const reference of findThemeCssUrlReferences(maskNonCodeCss(decodeCssEscapes(result.css)))) {
        if (!/^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=]*$/i.test(reference.target.trim())) throw error("INVALID_ARGUMENT", "Preview images must be raster data snapshots");
        approved.add(reference.target.trim());
      }
      let assetBytes = 0;
      for (const asset of approved) {
        const bytes = Buffer.from(asset.slice(asset.indexOf(",") + 1), "base64");
        assetBytes += bytes.length;
        if (assetBytes > THEME_ASSET_MAX_BYTES || themeRasterMime(bytes) !== asset.slice(5,asset.indexOf(";" )).toLowerCase()) throw error("INVALID_ARGUMENT", "Invalid or oversized preview image");
      }
      return owned(() => services.previewTheme!(pluginId, { ...input, css: result.css }, [...approved]),
        () => services.releaseThemePreview?.(pluginId));
    },
    async trial(local: string) {
      authorize();
      const services = getServices();
      if (!services.trialTheme) throw error("UNSUPPORTED", "Theme trial unavailable");
      if (typeof local !== "string" || !localId.test(local)) throw error("INVALID_ARGUMENT", "Expected a local theme id");
      const id = pluginThemeId(pluginId, local);
      if (themes.get(id)?.pluginId !== pluginId) throw error("NOT_FOUND", "Unknown owned theme");
      return owned(lifetime => services.trialTheme!(id, () => { lifetime.throwIfAborted(); authorize(); },
        { signal: lifetime, suspendDeadline: suspendTrialDeadline }));
    },
    async upsert(input: PluginThemeUpsertInput) {
      authorize();
      const themeId = String(input?.id ?? "").trim();
      if (!localId.test(themeId)) throw error("INVALID_ARGUMENT", `theme id must match [a-zA-Z][a-zA-Z0-9_-]{0,63}: ${themeId}`);
      const result = sanitizeThemeCss(String(input?.css ?? ""), THEME_CSS_MAX_BYTES, asset);
      if (!result.ok) throw error("INVALID_ARGUMENT", result.error);
      const id = pluginThemeId(pluginId, themeId);
      const previous = themes.get(id);
      themes.set(id, {
        id, pluginId, themeId, label: String(input?.label ?? "").trim() || themeId,
        base: input?.base === "light" ? "light" : "dark", css: result.css,
        ...(previous?.windowBackground ? { windowBackground: previous.windowBackground } : {}),
        ...(previous?.variablesCss ? { variablesCss: previous.variablesCss } : {}),
      });
      changed("themes.upsert", themeId);
    },
    async remove(themeId: string) {
      authorize();
      const local = String(themeId ?? "").trim();
      const id = local.startsWith("plugin:") ? local : pluginThemeId(pluginId, local);
      const existing = themes.get(id);
      if (existing?.pluginId !== pluginId) throw error("NOT_FOUND", `theme not found: ${local}`);
      themes.delete(id);
      changed("themes.remove", existing.themeId);
    },
  };
}
