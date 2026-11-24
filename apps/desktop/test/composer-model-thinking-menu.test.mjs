import { readComposerModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const [modelMenuSource, pickerSource] = await Promise.all([
  readComposerModule("hooks/useComposerModelMenu.ts"),
  readComposerModule("ComposerModelPicker.tsx"),
]);
const composerSource = `${modelMenuSource}\n${pickerSource}`;
const stylesSource = await loadStyles();

test("Composer uses one model × reasoning popover with a root and in-place submenus", () => {
  assert.match(composerSource, /useState<ComposerMenuView>\("root"\)/);
  assert.match(composerSource, /showView\("model"\)/);
  assert.doesNotMatch(composerSource, /showView\("thinking"\)/);
  assert.match(composerSource, /menuClassName="composer-model-menu composer-model-thinking-menu"/);
  assert.match(composerSource, /role="menuitem"[\s\S]*?aria-haspopup="menu"/);
  assert.match(composerSource, /className="composer-menu-back"/);
  assert.match(composerSource, /IconChevronLeft/);
  assert.doesNotMatch(composerSource, /className="composer-thinking"/);
  assert.doesNotMatch(composerSource, /className={`icon-btn mode-chip thinking-chip/);
});

test("model and reasoning selection return to the root without closing", () => {
  assert.match(composerSource, /await configureActiveSession\(\{[\s\S]*?thinkingLevel: nextThinkingLevel/);
  assert.match(composerSource, /setQuery\(""\);[\s\S]*?setView\("root"\)/);
  assert.match(composerSource, /const selectThinkingLevel = async/);
  assert.match(composerSource, /setView\("root"\);[\s\S]*?setThinkingHighlight\(-1\)/);
  assert.match(composerSource, /const thinkingMenuLevels = sessionThinkingMenuLevels\(availableThinkingLevels\)/);
});
test("the menu root carries a drag-only slider bound to the settings ladder", () => {
  // The Reasoning level entry row and its labelled stop list are gone: the
  // root is Model plus one continuous slider, and dragging stays on the ladder
  // the model binding enables in Settings.
  assert.doesNotMatch(pickerSource, /showView\("thinking"\)/);
  assert.doesNotMatch(composerSource, /composer-menu-entry-label">\{t\("chat.reasoningLevel"\)\}/);
  assert.match(composerSource, /\{thinkingMenuLevels\.length > 1 \? \(\s*<div className="composer-thinking-slider">/);
  assert.match(composerSource, /type="range"/);
  assert.match(composerSource, /className="composer-thinking-range"/);
  assert.match(composerSource, /aria-label=\{t\("chat.reasoningLevel"\)\}/);
  assert.match(composerSource, /aria-valuetext=\{thinkingLevelDisplayName\(thinkingMenuLevels\[thinkingSliderValue\] \?\? thinkingLevel, t\)\}/);
  assert.match(composerSource, /const commitThinkingLevel = /);
  assert.match(composerSource, /if \(!\(await commitThinkingLevel\(level\)\)\) return;/);
  assert.match(composerSource, /if \(level && level !== thinkingLevel\) void commitThinkingLevel\(level\);/);
  assert.match(composerSource, /if \(THINKING_SLIDER_KEYS\.has\(event\.key\)\) event\.stopPropagation\(\);/);
  assert.match(composerSource, /createLatestCommitQueue/);
  assert.match(composerSource, /thinkingQueueRef\.current\?\.invalidate\(\)/);
  assert.match(stylesSource, /\.composer-thinking-range::-webkit-slider-runnable-track/);
  assert.match(stylesSource, /\.composer-thinking-range::-webkit-slider-thumb/);
  assert.match(stylesSource, /\.composer-thinking-range::-moz-range-thumb/);
  assert.doesNotMatch(composerSource, /thinkingMode|showThinkingMode|ThinkingSelectionMode|thinkingCommitChainRef/);
});

test("root slider announces a localized level without rendering stop labels", () => {
  const root = pickerSource.slice(pickerSource.indexOf('{view === "root" ? ('), pickerSource.indexOf('className="composer-menu-back"'));
  assert.doesNotMatch(root, /thinkingMenuLevels\.map\(\(level, index\) =>/);
  assert.doesNotMatch(root, /thinkingLevelDisplayName\(level, t\)/);
  assert.match(root, /aria-valuetext=\{thinkingLevelDisplayName\(thinkingMenuLevels\[thinkingSliderValue\] \?\? thinkingLevel, t\)\}/);
  assert.match(root, /max=\{thinkingMenuLevels.length - 1\}/);
  assert.match(root, /commitThinkingLevel\(level\)/);
  assert.doesNotMatch(root, /title=\{level\}|>\s*\{level\}\s*<|thinkingMenuLevels\.filter/);
});

test("opening the combined menu preloads model metadata before its submenu", () => {
  assert.match(
    composerSource,
    /useEffect\(\(\) => \{\n    if \(!open\) return;\n    for \(const candidate of providers\)\s*\{/,
  );
  assert.match(composerSource, /void loadProviderModels\(candidate\.id\);/);
  assert.match(composerSource, /\}, \[loadProviderModels, open, providers\]\);/);
});

test("the combined chip and menu meet the compact accessible visual contract", () => {
  assert.match(composerSource, /aria-haspopup="menu"/);
  assert.match(composerSource, /aria-expanded=\{open\}/);
  assert.match(composerSource, /role="menuitemradio"/);
  assert.match(composerSource, /aria-checked=\{active\}/);
  assert.doesNotMatch(composerSource, /aria-checked=\{thinkingLevel === level\}/);
  assert.match(composerSource, /event\.key === "ArrowLeft"/);
  assert.match(composerSource, /event\.key === "Escape"/);
  assert.match(stylesSource, /\.composer-model-thinking-menu\s*\{[\s\S]*?position:\s*fixed;/);
  assert.match(stylesSource, /\.composer-model-thinking-menu\s*\{[\s\S]*?top:\s*0;/);
  assert.match(stylesSource, /\.composer-model-thinking-menu\s*\{[\s\S]*?width:\s*min\(300px,\s*calc\(100vw - 24px\)\)/);
  assert.doesNotMatch(composerSource, /className="composer-model-thinking-icon"/);
  assert.match(composerSource, /<IconBot size=\{14\} aria-hidden="true" \/>/);
  assert.doesNotMatch(stylesSource, /\.composer-model-thinking-icon\.is-off/);
  assert.match(stylesSource, /@media \(prefers-reduced-motion: reduce\)/);
});

test("the slider ladder still comes from the per-model binding configured in Settings", () => {
  // Settings per-model thinking levels -> thinkingProviderForModel
  // (binding.thinkingLevels) -> supportedThinkingLevels -> providerThinkingLevels
  // -> sessionThinkingMenuLevels. Dragging only rewrites the session level
  // through configureActiveSession, so the control cannot drift from Settings.
  assert.match(modelMenuSource, /thinkingProviderForModel\(/);
  assert.match(modelMenuSource, /const availableThinkingLevels = providerThinkingLevels\(thinkingProvider\)/);
  assert.match(modelMenuSource, /const thinkingMenuLevels = sessionThinkingMenuLevels\(availableThinkingLevels\)/);
  assert.match(modelMenuSource, /await current\.configureActiveSession\(\{/);
  assert.match(modelMenuSource, /thinkingLevel: level,/);
  assert.doesNotMatch(pickerSource, /thinkingLevels\.map|supportedThinkingLevels\.filter/);
});


test("model options are visually nested under their provider heading", () => {
  assert.match(composerSource, /composer-plus-item composer-model-option/);
  assert.match(
    stylesSource,
    /\.composer-model-group \.composer-model-option\s*\{[\s\S]*?padding-left:\s*22px/,
  );
});

test("model groups use the account-aware display name", () => {
  assert.match(composerSource, /composerProviderDisplayName\(candidate\)/);
  assert.match(composerSource, /composerProviderSearchText\(candidate\)/);
  assert.match(composerSource, /aria-label=\{group\.providerDisplayName\}/);
  assert.match(composerSource, /\{group\.providerDisplayName\}/);
});

test("provider headings establish a stronger type level than model rows", () => {
  assert.match(
    stylesSource,
    /\.composer-model-group-label\s*\{[\s\S]*?font-size:\s*var\(--text-md\)/,
  );
  assert.match(
    stylesSource,
    /\.composer-model-group \.composer-model-option\s*\{[\s\S]*?font-size:\s*var\(--text-sm\)[\s\S]*?font-weight:\s*var\(--font-weight-normal\)/,
  );
  assert.match(
    stylesSource,
    /:lang\(zh-CN\) \.composer-model-group-label\s*\{[\s\S]*?text-transform:\s*none/,
  );
});
