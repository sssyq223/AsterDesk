import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
const layout = readFileSync(new URL("../src/components/settings/AgentCapabilityLayout.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("../src/components/settings/AgentSubagentsPage.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles/settings.css", import.meta.url), "utf8");

test("custom subagent summaries open the existing full editor while row actions stay independent", () => {
  assert.match(layout, /onOpen\?: \(\) => void/);
  assert.match(layout, /tabIndex=\{onOpen \? 0 : undefined\}/);
  assert.match(layout, /target\.closest\("button, a, input, select, textarea"\)/);
  assert.match(layout, /event\.key === "Enter" \|\| event\.key === " "/);
  assert.match(page, /description=\{subagent\.description \|\| t\("settings\.noCapabilityDescription"\)\}/);
  assert.match(page, /onOpen=\{\(\) => void openEdit\(subagent\)\}/);
  const builtin = page.slice(page.indexOf("const renderBuiltin"), page.indexOf("const renderRow"));
  assert.match(builtin, /onOpen=\{\(\) => copyBuiltin\(definition\)\}/);
  assert.match(css, /\.agent-capability-row\[tabindex="0"\] \{ cursor: pointer; \}/);
});
