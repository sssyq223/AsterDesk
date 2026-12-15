import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

const panel = readFileSync(new URL("../src/components/AssistantPanel.tsx", import.meta.url), "utf8");
const persona = readFileSync(new URL("../src/components/AssistantPersonaDialog.tsx", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/components/assistant-panel.css", import.meta.url), "utf8");

test("panel text-field rules cannot expand checkboxes or radios", () => {
  assert.doesNotMatch(css, /\.assistant-panel\s+label\s*\{/);
  assert.doesNotMatch(css, /\.assistant-panel\s+input:not\(\[type=checkbox\]\)/);
  assert.match(css, /\.assistant-form-field\s+:is\(input:not\(\[type="checkbox"\]\):not\(\[type="radio"\]\), textarea, select\)/);
  assert.match(css, /input\[type="radio"\]\s*\{[^}]*flex:\s*0 0 16px[^}]*width:\s*16px/);
});

test("tasks panel stays focused on assistant-owned work and delegates environment settings to AssistantPersonaDialog", () => {
  assert.doesNotMatch(panel, /assistant-panel-intro/);
  assert.doesNotMatch(panel, /新建任务/);
  assert.doesNotMatch(panel, /AssistantEnvironmentSettings/);
  assert.match(panel, /openDelegatedItems/);
  assert.match(panel, /openManagedTasks/);
  assert.match(persona, /<AssistantEnvironmentSettings\b/);
});

test("panel keeps responsive sizing, bounded scrolling and explicit empty states", () => {
  assert.match(css, /width:\s*min\(920px, calc\(100vw - 32px\)\)/);
  assert.match(css, /@media \(max-width: 520px\)/);
  assert.match(css, /overscroll-behavior:\s*contain/);
  assert.match(css, /\.assistant-panel-tabs/);
  assert.match(css, /\.assistant-panel-view\s*\{[^}]*overflow:\s*auto/);
  assert.match(panel, /role="tablist"/);
  assert.match(panel, /role="tabpanel"/);
  assert.match(panel, /hidden=\{activeTab !== "tasks"\}/);
  assert.match(panel, /assistant-managed-title/);
  assert.match(panel, /assistant-inbox-title/);
  assert.match(panel, /还没有任务/);
  assert.match(panel, /暂无汇报/);
});

test("panel keeps tabs mounted while switching independent views", () => {
  assert.match(panel, /const \[activeTab, setActiveTab\] = useState<PanelTab>\(initialTab \?\? "tasks"\)/);
  assert.match(panel, /assistant-panel-tabpanel-reminders/);
  assert.doesNotMatch(panel, /assistant-panel-tabpanel-settings/);
  assert.match(panel, /onKeyDown=\{event => moveTab\(event, tab\.id\)\}/);
  assert.match(css, /\.assistant-panel-view\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
});

test("all assistant management views share the central dialog shell", () => {
  for (const name of ["AssistantPanel", "AssistantPersonaDialog", "UnifiedMemoryManager"]) {
    const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
    assert.match(source, /<CentralDialog /);
    assert.doesNotMatch(source, /createPortal/);
  }
  const shared = readFileSync(new URL("../src/components/central-dialog.css", import.meta.url), "utf8");
  assert.match(shared, /width: min\(900px, 100%\)/);
  assert.match(shared, /position: relative; inset: auto/);
  assert.match(panel, /aria-modal="true"/);
  assert.match(panel, /useBlockingOverlay\(\)/);
});
