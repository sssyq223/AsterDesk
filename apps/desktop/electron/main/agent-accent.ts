import { resolveAgentAccent, resolveAppearanceColor, contrastText } from "../../src/lib/appearance-colors.ts";

/**
 * The "an agent is driving this right now" colour pair, resolved once from
 * `AppSettings.userMessageColor` so every consumer agrees on it.
 *
 * Two consumers need it and neither can reach the other's state: the appearance
 * broadcast (plugin panels and plugin processes, live) and the plugin process
 * environment (handed over at spawn). A module of its own keeps that shared
 * value out of both, instead of one importing the other's lifecycle state.
 *
 * The raw setting is stored, not the resolved pair: the palette is the
 * contract, so a value the palette later learns to map needs no migration here.
 */
let userMessageColor: string | undefined;
let cursorDark = false;
const cursorListeners = new Set<() => void>();

export function setAgentAccentSource(value: string | undefined): void {
  if (value === userMessageColor) return;
  userMessageColor = value;
  for (const listener of cursorListeners) listener();
}

/** Literal user-bubble fill, including custom HEX values; no hue remapping. */
export function currentAgentCursor(): { fill: string; stroke: string } {
  const fill = (!cursorDark && resolveAppearanceColor(userMessageColor)) || "#000000";
  return { fill, stroke: contrastText(fill) };
}

export function setAgentCursorDark(dark: boolean): void {
  if (cursorDark === dark) return;
  cursorDark = dark;
  for (const listener of cursorListeners) listener();
}

export function onAgentCursorChanged(listener: () => void): () => void {
  cursorListeners.add(listener);
  return () => { cursorListeners.delete(listener); };
}

export function currentAgentAccent(): { strong: string; link: string } {
  return resolveAgentAccent(userMessageColor);
}
