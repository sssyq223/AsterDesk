import {
  resolveAppearanceColor,
  resolveAppearanceForeground,
  resolveFontScale,
} from "@asterdesk/shared";

/** Non-secret appearance preferences shared with isolated plugin documents. */
export function pluginAppearancePreferences(settings?: {
  fontFamily?: unknown;
  fontScale?: unknown;
  fontSize?: unknown;
  shellColor?: unknown;
  userMessageColor?: unknown;
} | null) {
  const font = settings?.fontFamily;
  const user = typeof settings?.userMessageColor === "string" ? settings.userMessageColor : undefined;
  const fontScale = resolveFontScale(settings ?? {});
  return {
    fontScale,
    typography: {
      fontFamily: typeof font === "string" && font.length <= 200 && !/[\x00-\x1f;{}]/.test(font) ? font : null,
      fontScale,
    },
    colors: {
      shell: resolveAppearanceColor(typeof settings?.shellColor === "string" ? settings.shellColor : undefined),
      userBackground: resolveAppearanceColor(user),
      userForeground: resolveAppearanceForeground(user),
    },
  };
}
