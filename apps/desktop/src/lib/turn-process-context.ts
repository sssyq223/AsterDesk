import { createContext } from "react";
import type { RuntimeTurnTiming } from "./turn-process";

/** Frontend-only timing retained by the mounted session pane, not persisted. */
export const TurnProcessTimingContext = createContext<ReadonlyMap<string, RuntimeTurnTiming>>(new Map());
/** An expanded whole-turn disclosure must keep stored reasoning accessible in either mode. */
export const TurnProcessDetailsContext = createContext(false);

/** Only reader choices/search reveals are retained, never automatic live state. */
export type TurnProcessDisclosureChoice = { open?: boolean; revealRequest?: number };
export type TurnProcessDisclosures = Map<string, TurnProcessDisclosureChoice>;
/** Owned by a session pane; no shared default Map or cross-session retention. */
export const TurnProcessDisclosureContext = createContext<TurnProcessDisclosures | undefined>(undefined);

export function turnProcessDisclosureChoice(choices: TurnProcessDisclosures | undefined, key: string) {
  if (!choices) return undefined;
  let choice = choices.get(key);
  if (!choice) {
    choice = {};
    choices.set(key, choice);
  }
  return choice;
}
