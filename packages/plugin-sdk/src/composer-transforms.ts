import type { PluginLocalizedString } from "./index.js";
import { label, record } from "./ui-label.js";

/** A user-invoked rewrite of the current composer draft. */
export type PluginComposerTransformContrib = {
  id: string;
  title: string | PluginLocalizedString;
  undoTitle?: string | PluginLocalizedString;
};

/** Excludes conversation history, attachments and file paths. */
export type PluginComposerTransformInput = {
  id: string;
  text: string;
  modelKey?: string;
};

export function validateComposerTransforms(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 32) {
    return "contributes.composerTransforms must be an array of at most 32 entries";
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!record(entry, ["id", "title", "undoTitle"])) {
      return "invalid contributes.composerTransforms entry";
    }
    const { id, title, undoTitle } = entry;
    if (typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)) {
      return "composer transform id is missing or invalid";
    }
    if (seen.has(id)) return `duplicate composer transform id "${id}"`;
    seen.add(id);
    if (!label(title)) return `composer transform "${id}" requires a valid title`;
    if ("undoTitle" in entry && !label(undoTitle)) {
      return `composer transform "${id}" has an invalid undoTitle`;
    }
  }
}
