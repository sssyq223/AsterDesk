import type { PluginLocalizedString } from "./index.js";

type Label = string | PluginLocalizedString;

/** Data-only host controls. Command targets must belong to this plugin. */
export type PluginUiSlot = {
  id: string;
  slot: "userAction" | "assistantAction" | "composerControl";
  position: "left" | "right";
  title: Label;
  order?: number;
  command?: string;
  items?: { title: Label; command: string }[];
  tone?: "neutral" | "success" | "warning" | "error";
};

const invalid = "invalid contributes.uiSlots";
const slotFields = ["id", "slot", "position", "title", "order", "command", "items", "tone"];
const encoder = new TextEncoder();

function record(value: unknown, allowed?: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (!allowed || Object.keys(value).every(key => allowed.includes(key)));
}

function text(value: unknown): boolean {
  return typeof value === "string" && value.length <= 128 && Boolean(value.trim()) &&
    !/[\u0000-\u001f\u007f]/u.test(value) && encoder.encode(value).length <= 128;
}

function label(value: unknown): boolean {
  return text(value) || (record(value, ["en", "zh-CN"]) && text(value.en) && text(value["zh-CN"]));
}

/** Check untrusted manifest data even when called before full manifest validation. */
export function validateUiSlots(manifest: unknown): string | undefined {
  if (!record(manifest)) return invalid;
  const { contributes } = manifest;
  if (contributes === undefined) return;
  if (!record(contributes)) return invalid;
  const { uiSlots, commands = [] } = contributes;
  if (uiSlots === undefined) return;
  if (!Array.isArray(uiSlots) || uiSlots.length > 32 || !Array.isArray(commands)) return invalid;

  const declared = new Set<string>();
  for (const command of commands) {
    if (!record(command) || typeof command.id !== "string" || !command.id.trim()) return invalid;
    declared.add(command.id);
  }
  const owned = (id: unknown) => typeof id === "string" && declared.has(id) &&
    !id.startsWith("builtin.") && !id.startsWith("extension:");

  const seen = new Set<string>();
  for (const entry of uiSlots) {
    if (!record(entry, slotFields)) return invalid;
    const { id, slot, position, title, order, command, items, tone } = entry;
    if (typeof id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id) || seen.has(id)) return invalid;
    seen.add(id);
    if (slot !== "userAction" && slot !== "assistantAction" && slot !== "composerControl") return invalid;
    if ((position !== "left" && position !== "right") || !label(title)) return invalid;
    if (order !== undefined && (typeof order !== "number" || !Number.isInteger(order) || Math.abs(order) > 1000)) return invalid;
    if (command !== undefined && !owned(command)) return invalid;
    if (tone !== undefined && (command !== undefined || items !== undefined ||
        (tone !== "neutral" && tone !== "success" && tone !== "warning" && tone !== "error"))) return invalid;
    if (items !== undefined) {
      if (command !== undefined || !Array.isArray(items) || !items.length || items.length > 12) return invalid;
      for (const item of items) {
        if (!record(item, ["title", "command"]) || !label(item.title) || !owned(item.command)) return invalid;
      }
    }
  }
}
