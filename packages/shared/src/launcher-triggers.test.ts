import { describe, expect, it } from "vitest";
import {
  matchLauncherTrigger,
  type LauncherPayload,
  type LauncherTriggerMeta,
  type PluginLauncherTriggerContrib,
} from "./index.js";

describe("matchLauncherTrigger", () => {
  it("matches the entire trimmed text after title resolution", () => {
    const entry: PluginLauncherTriggerContrib = {
      id: "km", pattern: "\\d+\\s*km", flags: "iu", title: { en: "Distance", "zh-CN": "\u8ddd\u79bb" },
    };
    const trigger: LauncherTriggerMeta = { ...entry, title: "Distance" };
    const payload: LauncherPayload = { triggerId: trigger.id, payload: " 12 KM " };
    expect(matchLauncherTrigger(trigger, payload.payload)).toBe(true);
    expect(matchLauncherTrigger(trigger, "run 12 km")).toBe(false);
    expect(matchLauncherTrigger(trigger, "12 km/h")).toBe(false);
    expect(matchLauncherTrigger({ id: "x", pattern: "a|ab" }, "ab")).toBe(true);
    const multiline = { id: "x", pattern: "^a$", flags: "m" };
    expect(matchLauncherTrigger(multiline, "a\nb")).toBe(false);
    expect(matchLauncherTrigger(multiline, "b\na")).toBe(false);
    expect(matchLauncherTrigger({ id: "x", pattern: "a.b", flags: "s" }, "a\nb")).toBe(true);
  });

  it("limits input after trimming, not before", () => {
    const trigger = { id: "x", pattern: ".*" };
    expect(matchLauncherTrigger(trigger, " \n")).toBe(false);
    expect(matchLauncherTrigger(trigger, ` ${"a".repeat(256)} `)).toBe(true);
    expect(matchLauncherTrigger(trigger, "a".repeat(257))).toBe(false);
  });

  it("rejects unsafe and malformed declarations without throwing", () => {
    for (const pattern of ["(a+)+", "((a+))+", "(?:a|aa){1,2}", "(a?)*", "(a{1,2})+",
      "[", "a)", "a\\", "[z-a]", "a{2,1}", "a".repeat(201), " "]) {
      expect(matchLauncherTrigger({ id: "x", pattern }, "aa"), pattern).toBe(false);
    }
    for (const flags of ["g", "ii", "y", "v"]) {
      expect(matchLauncherTrigger({ id: "x", pattern: "a", flags }, "a")).toBe(false);
    }
    expect(matchLauncherTrigger({ id: "x", pattern: "(?:ab)+" }, "abab")).toBe(true);
    expect(matchLauncherTrigger({ id: "x", pattern: "[+?*()|]+" }, "()|+")).toBe(true);
    expect(matchLauncherTrigger({ id: "x", pattern: "\\(a\\+\\)" }, "(a+)")).toBe(true);
  });
});
