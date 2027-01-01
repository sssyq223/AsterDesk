import { expect, it } from "vitest";
import { validateManifest } from "./index.js";
const strategy = { id: "notes", name: "Notes", apiVersion: 1 };
const base = { schemaVersion: 1, id: "demo.notes", name: "Notes", version: "1.0.0", main: "main.js" };
it("admits strategies only with a valid trusted-extension declaration and grant", () => {
  expect(validateManifest({ ...base, contributes: { contextStrategies: [strategy] } }).ok).toBe(false);
  expect(validateManifest({ ...base, contributes: { agentExtensions: ["agent.ts"], contextStrategies: [strategy] } }).ok).toBe(false);
  const valid = { ...base, permissions: ["agent.extension"], contributes: { agentExtensions: ["agent.ts"], contextStrategies: [strategy] } };
  expect(validateManifest(valid).ok).toBe(true);
  for (const contextStrategies of [[strategy, strategy], [{ ...strategy, apiVersion: 2 }], [{ ...strategy, id: "bad/path" }], [{ ...strategy, name: " " }], [{ ...strategy, description: "x".repeat(513) }], Array(9).fill(strategy), null]) {
    expect(validateManifest({ ...valid, contributes: { ...valid.contributes, contextStrategies } }).ok).toBe(false);
  }
});
it("keeps existing valid extension-only manifests compatible", () => {
  expect(validateManifest({ ...base, permissions: ["agent.extension"], contributes: { agentExtensions: ["agent.ts"] } }).ok).toBe(true);
});
