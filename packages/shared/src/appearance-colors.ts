import type { AppSettings } from "./types/settings.js";

export const APPEARANCE_PRESETS = {
  blue: "#E7F2FF", green: "#DDF3E5", yellow: "#FCF5DC", pink: "#FCECF5",
  orange: "#FCE8DC", purple: "#EDE5FC", black: "#000000",
} as const;
const PRESET_INKS: Record<keyof typeof APPEARANCE_PRESETS, string> = {
  blue: "#274766", green: "#34543E", yellow: "#6B4F2A", pink: "#684354",
  orange: "#6B4933", purple: "#48376C", black: "#FFFFFF",
};
/**
 * Accents for "an agent is driving this right now": the computer-use hand-over
 * frame and the AI-connected browser tab. They are not bubble tints — they carry
 * status weight — so each preset gets the same two OKLCh slots with the hue
 * rotated to that preset's ink, which keeps the weight identical across themes
 * while the family changes. The blue row is the shipped pair, kept byte-exact so
 * the default look does not drift.
 *
 * `strong` is the computer-use frame, `link` is the browser tab badge. The 1.0x
 * lightness step between them is deliberate: it is what makes the two readable
 * as one family without becoming the same colour.
 */
const AGENT_ACCENTS: Record<keyof typeof APPEARANCE_PRESETS, { strong: string; link: string }> = {
  blue: { strong: "#1A5CE0", link: "#5186d8" },
  green: { strong: "#007E43", link: "#319E5E" },
  yellow: { strong: "#8F5D01", link: "#B67700" },
  pink: { strong: "#B90C79", link: "#C26091" },
  orange: { strong: "#A14F01", link: "#C56C28" },
  purple: { strong: "#7A3FD1", link: "#9073CE" },
  // Black is the neutral preset: it carries no hue, so the accent stays blue
  // rather than inventing a tint the user never chose.
  black: { strong: "#1A5CE0", link: "#5186d8" },
};
const DEFAULT_AGENT_ACCENT = AGENT_ACCENTS.blue;
export function resolveAgentAccent(value: string | undefined): { strong: string; link: string } {
  if (value && Object.hasOwn(AGENT_ACCENTS, value)) {
    return AGENT_ACCENTS[value as keyof typeof AGENT_ACCENTS];
  }
  // A custom colour carries no preset hue, so there is nothing to rotate to.
  return DEFAULT_AGENT_ACCENT;
}
export const APPEARANCE_TARGETS = ["userMessageColor", "shellColor"] as const;
export type AppearanceTarget = (typeof APPEARANCE_TARGETS)[number];
/**
 * Colour slots that only exist for compatibility with an older profile. They
 * are never written: the surfaces they used to paint now follow their owning
 * slot, so keeping the field keeps an old profile parseable without letting a
 * stale value repaint anything.
 */
export const APPEARANCE_RETIRED_TARGETS = ["sessionMessageColor"] as const;
/**
 * A colour the app can paint: a complete six-digit HEX, or nothing. Partial
 * input is rejected rather than guessed at, because a half-typed value would
 * repaint the whole surface on every keystroke.
 */
export function normalizeHex(value: string | undefined): string | null {
  if (!value) return null;
  const raw = value.trim().replace(/^#/, "");
  return /^[0-9a-fA-F]{6}$/.test(raw) ? `#${raw.toUpperCase()}` : null;
}
export function resolveAppearanceColor(value: string | undefined): string | null {
  if (!value) return null;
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
  return resolveAppearanceColor(value);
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
/**
 * Strength the user's shell seed is painted at. A fixed, small chroma keeps the
 * ladder quiet: inheriting the seed's own chroma instead renders a saturated
 * input (#3BA55D) as a near-black #003100 on the rail, which is not a palette a
 * user picking "green" would recognise as their choice.
 */
const SHELL_SEED_CHROMA = "0.015";
const SHELL_SEED_CHROMA_VAR = "--ds-shell-chroma";
/**
 * An achromatic seed carries no hue, and `oklch(from <grey> <L> <c> h)`
 * substitutes hue 0 for `h` once the source has no chroma — a grey seed at
 * chroma 0.015 renders pale red (#f4e7eb), not grey. Neutral seeds therefore
 * keep chroma 0, which is also what makes the shipped black and white presets
 * safe to pick as a shell colour.
 */
function shellChroma(hex: string): string {
  const color = normalizeHex(hex);
  if (!color) return "0";
  const channels = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
  return Math.max(...channels) - Math.min(...channels) < 6 ? "0" : SHELL_SEED_CHROMA;
}
const prefixes: Record<AppearanceTarget, string> = {
  // Cross-session turns reuse the user palette: they answer a user message, so a
  // second palette let two settings describe one conversation.
  userMessageColor: "user", shellColor: "shell",
};
type AppearanceRoot = {
  dataset: { theme?: string };
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
  toggleAttribute(name: string, force: boolean): unknown;
};

export function applyAppearanceColors(root: AppearanceRoot, settings?: Pick<AppSettings, AppearanceTarget> | null): void {
  // Keep the user's choices, but let dark/system-dark/plugin-dark themes own
  // all surfaces. Reapplying after a theme change restores the light palette.
  const colors = root.dataset?.theme === "dark" ? undefined : settings;
  for (const target of APPEARANCE_TARGETS) {
    const color = resolveAppearanceColor(colors?.[target]);
    const prefix = prefixes[target];
    // The shell seed is not a bg/fg pair: it names the hue the light ladder
    // derives three tones from, so it writes the seed plus one shared strength
    // instead of a surface and its ink. Dark has a single tone and `colors` is
    // already undefined there, so this falls back to the shipped neutral.
    if (target === "shellColor") {
      if (color) {
        root.style.setProperty("--ds-shell-seed", color);
        root.style.setProperty(SHELL_SEED_CHROMA_VAR, shellChroma(color));
      } else {
        root.style.removeProperty("--ds-shell-seed");
        root.style.removeProperty(SHELL_SEED_CHROMA_VAR);
      }
      continue;
    }
    for (const [suffix, value] of [["bg", color], ["fg", resolveAppearanceForeground(colors?.[target])]] as const) {
      const variable = `--appearance-${prefix}-${suffix}`;
      if (value) root.style.setProperty(variable, value);
      else root.style.removeProperty(variable);
    }
    root.toggleAttribute(`data-color-${prefix}`, Boolean(color));
  }
  // Send and stop actions use the same background and ink as the user bubble.
  const sendColor = resolveSendButtonColor(colors?.userMessageColor);
  for (const [suffix, value] of [["bg", sendColor], ["fg", resolveAppearanceForeground(colors?.userMessageColor)]] as const) {
    const variable = `--appearance-send-${suffix}`;
    if (value) root.style.setProperty(variable, value);
    else root.style.removeProperty(variable);
  }
  // The browser AI tab reads `--ds-text-link`, which was only ever a CSS fallback,
  // so writing it here is what makes that tab follow the appearance preset. The
  // hand-over frame takes the same family from `currentAgentAccent` in main,
  // which is why there is no matching custom property to set alongside it.
  root.style.setProperty("--ds-text-link", resolveAgentAccent(colors?.userMessageColor).link);
}
