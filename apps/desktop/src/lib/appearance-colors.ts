import type { AppSettings } from "@asterdesk/shared";

export const APPEARANCE_PRESETS = {
  blue: "#E7F2FF", green: "#DDF3E5", yellow: "#FCF5DC", pink: "#FCECF5",
  orange: "#FCE8DC", purple: "#EDE5FC", black: "#000000",
} as const;
const PRESET_INKS: Record<keyof typeof APPEARANCE_PRESETS, string> = {
  blue: "#274766", green: "#34543E", yellow: "#6B4F2A", pink: "#684354",
  orange: "#6B4933", purple: "#48376C", black: "#FFFFFF",
};
const PRESET_ACCENTS: Record<keyof typeof APPEARANCE_PRESETS, string> = {
  blue: "#3A83F7", green: "#00B89C", yellow: "#F8C83E", pink: "#F064AD",
  orange: "#F58A46", purple: "#A259F7", black: "#000000",
};
export type AppearanceTarget = "userMessageColor" | "sessionMessageColor" | "sidebarColor";
export const APPEARANCE_TARGETS: AppearanceTarget[] = ["userMessageColor", "sessionMessageColor", "sidebarColor"];
export function normalizeHex(value: string): string | null {
  const hex = value.trim();
  return /^#[0-9a-f]{6}$/i.test(hex) ? hex.toUpperCase() : null;
}
export function resolveAppearanceColor(value: string | undefined): string | null {
  if (!value || value === "default") return null;
  return Object.hasOwn(APPEARANCE_PRESETS, value)
    ? APPEARANCE_PRESETS[value as keyof typeof APPEARANCE_PRESETS]
    : normalizeHex(value);
}
export function resolveAppearanceForeground(value: string | undefined): string | null {
  const background = resolveAppearanceColor(value);
  if (!background) return null;
  return value && Object.hasOwn(PRESET_INKS, value)
    ? PRESET_INKS[value as keyof typeof PRESET_INKS]
    : contrastText(background);
}
export function resolveSendButtonColor(value: string | undefined): string | null {
  return value && Object.hasOwn(PRESET_ACCENTS, value)
    ? PRESET_ACCENTS[value as keyof typeof PRESET_ACCENTS]
    : resolveAppearanceColor(value);
}
export function contrastText(hex: string): string {
  const color = normalizeHex(hex);
  if (!color) return "#000000";
  const rgb = [1, 3, 5].map(i => {
    const channel = parseInt(color.slice(i, i + 2), 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const light = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? "#000000" : "#FFFFFF";
}
const prefixes: Record<AppearanceTarget, string> = {
  userMessageColor: "user", sessionMessageColor: "session", sidebarColor: "sidebar",
};
export function applyAppearanceColors(root: HTMLElement, settings?: Pick<AppSettings, AppearanceTarget> | null): void {
  // Keep the user's choices, but let dark/system-dark/plugin-dark themes own
  // all surfaces. Reapplying after a theme change restores the light palette.
  const colors = root.dataset?.theme === "dark" ? undefined : settings;
  for (const target of APPEARANCE_TARGETS) {
    const color = resolveAppearanceColor(colors?.[target]);
    const prefix = prefixes[target];
    for (const [suffix, value] of [["bg", color], ["fg", resolveAppearanceForeground(colors?.[target])]] as const) {
      const variable = `--appearance-${prefix}-${suffix}`;
      if (value) root.style.setProperty(variable, value);
      else root.style.removeProperty(variable);
    }
    root.toggleAttribute(`data-color-${prefix}`, Boolean(color));
  }
  // Pastel presets use an accent action; custom HEX is used literally.
  const sendColor = resolveSendButtonColor(colors?.userMessageColor);
  for (const [suffix, value] of [["bg", sendColor], ["fg", sendColor ? contrastText(sendColor) : null]] as const) {
    const variable = `--appearance-send-${suffix}`;
    if (value) root.style.setProperty(variable, value);
    else root.style.removeProperty(variable);
  }
}
