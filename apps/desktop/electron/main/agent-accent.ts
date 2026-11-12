import { resolveAgentAccent } from "../../src/lib/appearance-colors.ts";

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

export function setAgentAccentSource(value: string | undefined): void {
  userMessageColor = value;
}

export function currentAgentAccent(): { strong: string; link: string } {
  return resolveAgentAccent(userMessageColor);
}
