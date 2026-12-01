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
    applyAppearanceColors(light, { userMessageColor: "blue" });
    expect(light.read("--appearance-user-bg")).toBe("#E7F2FF");
    expect(light.has("data-color-user")).toBe(true);

    const dark = fakeRoot("dark");
    applyAppearanceColors(dark, { userMessageColor: "blue" });
    expect(dark.read("--appearance-user-bg")).toBeUndefined();
    expect(dark.has("data-color-user")).toBe(false);
  });

  it("paints cross-session turns from the user palette instead of a second one", () => {
    // Cross-session turns answer a user message, so the second colour slot was
    // retired. A stale value in an older profile must not repaint anything, and
    // the surface it used to own reads the user pair.
    const root = fakeRoot("light");
    applyAppearanceColors(root, {
      userMessageColor: "blue",
      sessionMessageColor: "green",
    } as never);
    expect(root.read("--appearance-user-bg")).toBe("#E7F2FF");
    expect(root.read("--appearance-session-bg")).toBeUndefined();
    expect(root.has("data-color-session")).toBe(false);
  });

  it("clears the variables when no colour is chosen", () => {
    const root = fakeRoot("light");
    applyAppearanceColors(root, { userMessageColor: "blue" });
    expect(root.read("--appearance-user-bg")).toBe("#E7F2FF");
    applyAppearanceColors(root, null);
    expect(root.read("--appearance-user-bg")).toBeUndefined();
    expect(root.has("data-color-user")).toBe(false);
  });

  it("seeds the light shell ladder and leaves dark on its single tone", () => {
    // One choice has to reach all three columns: the seed carries the hue while
    // each rung keeps its own lightness token, so this writes the seed plus one
    // shared strength rather than a surface colour.
    const light = fakeRoot("light");
    applyAppearanceColors(light, { shellColor: "pink" });
    expect(light.read("--ds-shell-seed")).toBe("#FCECF5");
    expect(light.read("--ds-shell-chroma")).toBe("0.015");
    // A named preset and a custom HEX take the same path.
    applyAppearanceColors(light, { shellColor: "#3BA55D" });
    expect(light.read("--ds-shell-seed")).toBe("#3BA55D");
    // An achromatic seed has no hue to inherit: `oklch(from <grey> <L> <c> h)`
    // substitutes hue 0 and paints pale red, so a neutral seed keeps chroma 0.
    applyAppearanceColors(light, { shellColor: "black" });
    expect(light.read("--ds-shell-seed")).toBe("#000000");
    expect(light.read("--ds-shell-chroma")).toBe("0");

    // Dark has one tone, so the seed must never be written there.
    const dark = fakeRoot("dark");
    applyAppearanceColors(dark, { shellColor: "pink" });
    expect(dark.read("--ds-shell-seed")).toBeUndefined();
    expect(dark.read("--ds-shell-chroma")).toBeUndefined();
  });

  it("restores the shipped neutral when the shell colour is cleared", () => {
    const root = fakeRoot("light");
    applyAppearanceColors(root, { shellColor: "green" });
    expect(root.read("--ds-shell-seed")).toBe("#DDF3E5");
    // Removing the inline values is what falls back to the :root neutral seed
    // and chroma 0, so every column resolves to the grey it shipped with.
    applyAppearanceColors(root, null);
    expect(root.read("--ds-shell-seed")).toBeUndefined();
    expect(root.read("--ds-shell-chroma")).toBeUndefined();
  });
});
