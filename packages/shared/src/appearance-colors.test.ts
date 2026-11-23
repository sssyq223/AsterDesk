import { describe, expect, it } from "vitest";
import {
  APPEARANCE_PRESETS,
  applyAppearanceColors,
  normalizeHex,
  resolveAppearanceColor,
  resolveAppearanceForeground,
} from "./appearance-colors.js";

/** Minimal stand-in for an element: only `style` and `dataset` are read. */
function fakeRoot(theme?: string) {
  const vars = new Map<string, string>();
  const attributes = new Set<string>();
  return {
    dataset: { theme },
    style: {
      setProperty: (name: string, value: string) => void vars.set(name, value),
      removeProperty: (name: string) => void vars.delete(name),
    },
    toggleAttribute: (name: string, force: boolean) => {
      if (force) attributes.add(name);
      else attributes.delete(name);
    },
    read: (name: string) => vars.get(name),
    has: (name: string) => attributes.has(name),
  };
}

describe("appearance colours", () => {
  it("resolves every shipped preset and its ink", () => {
    for (const [name, hex] of Object.entries(APPEARANCE_PRESETS)) {
      expect(resolveAppearanceColor(name)).toBe(hex);
      expect(resolveAppearanceForeground(name)).toMatch(/^#[0-9A-F]{6}$/);
    }
    expect(resolveAppearanceColor("blue")).toBe("#E7F2FF");
    expect(resolveAppearanceForeground("black")).toBe("#FFFFFF");
  });

  it("rejects partial custom input instead of guessing", () => {
    expect(normalizeHex("#abc")).toBeNull();
    expect(normalizeHex("zzzzzz")).toBeNull();
    expect(normalizeHex(" e7f2ff ")).toBe("#E7F2FF");
    expect(resolveAppearanceColor(undefined)).toBeNull();
    expect(resolveAppearanceColor("chartreuse")).toBeNull();
  });

  it("derives readable ink for a custom colour", () => {
    expect(resolveAppearanceForeground("#FFD84D")).toBe("#000000");
    expect(resolveAppearanceForeground("#101010")).toBe("#FFFFFF");
  });

  it("writes the desktop variables and lets dark themes own surfaces", () => {
    const light = fakeRoot("light");
    applyAppearanceColors(light, { userMessageColor: "blue", sessionMessageColor: "green", sidebarColor: "pink" });
    expect(light.read("--appearance-user-bg")).toBe("#E7F2FF");
    expect(light.read("--appearance-session-bg")).toBe("#DDF3E5");
    expect(light.read("--appearance-sidebar-bg")).toBe("#FCECF5");
    expect(light.has("data-color-user")).toBe(true);

    const dark = fakeRoot("dark");
    applyAppearanceColors(dark, { userMessageColor: "blue" });
    expect(dark.read("--appearance-user-bg")).toBeUndefined();
    expect(dark.has("data-color-user")).toBe(false);
  });

  it("clears the variables when no colour is chosen", () => {
    const root = fakeRoot("light");
    applyAppearanceColors(root, { userMessageColor: "blue" });
    expect(root.read("--appearance-user-bg")).toBe("#E7F2FF");
    applyAppearanceColors(root, null);
    expect(root.read("--appearance-user-bg")).toBeUndefined();
    expect(root.has("data-color-user")).toBe(false);
  });
});
