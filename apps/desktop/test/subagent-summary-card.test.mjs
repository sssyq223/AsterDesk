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
  assert.match(builtin, /onOpen=\{\(\) => configureBuiltin\(definition\)\}/);
  const configure = page.slice(page.indexOf("const configureBuiltin"), page.indexOf("const save = async"));
  assert.match(configure, /if \(existing\) \{\s*void openEdit\(existing\);\s*return;/);
  assert.match(configure, /setEditor\(\{\s*draft: \{\s*\.\.\.draftFromDefinition\(definition\)/);
  // Both summary entries reach the full sheet, including persisted body reads
  // and the save path; switching a row must not accidentally open that sheet.
  const openEdit = page.slice(page.indexOf("const openEdit = async"), page.indexOf("const configureBuiltin"));
  assert.match(openEdit, /await api\.readUserSubagent\(subagent\.id\)/);
  assert.match(openEdit, /draft: draftFromRecord\(result\.subagent \?\? subagent, result\.body \?\? ""\)/);
  assert.match(page, /<SubagentEditorSheet\s+draft=\{editor\.draft\}/);
  assert.match(page, /onSave=\{\(\) => void save\(\)\}/);
  assert.match(page, /if \(editing\) await api\.updateUserSubagent\(editing\.id, payload\);/);
  assert.match(page, /else await api\.createUserSubagent\(payload\);/);
  assert.match(builtin, /<CapabilityButton[\s\S]*?onClick=\{\(\) => configureBuiltin\(definition\)\}/);
  assert.match(builtin, /<CapabilityToggle[\s\S]*?onChange=\{\(\) => void toggleBuiltin\(definition\)\}/);
  const owned = page.slice(page.indexOf("const renderRow"), page.indexOf("const addButton"));
  assert.match(owned, /<CapabilityRowMenu/);
  assert.match(owned, /<CapabilityToggle[\s\S]*?onChange=\{\(\) => void toggle\(subagent\)\}/);
  assert.match(layout, /if \(event\.target !== event\.currentTarget\) return;/);
  assert.match(css, /\.agent-capability-row\[tabindex="0"\] \{ cursor: pointer; \}/);
});
