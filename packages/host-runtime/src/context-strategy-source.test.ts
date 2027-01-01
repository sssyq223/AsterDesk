import { expect, it } from "vitest";
import { ContextStrategySource } from "./context-strategy-source.js";

it("allows more than 100 replacements, rejects worker ordering claims, and resets only with a new Host", () => {
  const host = {}; const first = new ContextStrategySource(); first.bind(host);
  for (let generation = 2; generation <= 151; generation++) {
    const replacement = new ContextStrategySource(); replacement.bind(host);
    expect(replacement.stamp(host, { sourceGeneration: 9999 }).sourceGeneration).toBe(generation);
  }
  first.bind(host);
  expect(first.stamp(host, {}).sourceGeneration).toBe(1);
  const newHost = {}; first.bind(newHost);
  expect(first.stamp(newHost, {}).sourceGeneration).toBe(1);
  expect(first.stamp(host, {}).sourceGeneration).toBe(1);
  expect(() => first.stamp({}, {})).toThrow("not bound");
});
