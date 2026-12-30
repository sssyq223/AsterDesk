import { readComposerModule } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";

const [modelMenuSource, pickerShellSource] = await Promise.all([
  readComposerModule("hooks/useComposerModelMenu.ts"),
  readComposerModule("ComposerModelPicker.tsx"),
]);
const sliderSource = await readFile(new URL("../../../packages/chat-ui/src/thinking-slider.tsx", import.meta.url), "utf8");
const pickerSource = `${pickerShellSource}\n${sliderSource}`;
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
test("the menu root carries a prototype slider bound to the settings ladder", () => {
  assert.doesNotMatch(pickerSource, /showView\("thinking"\)/);
  assert.doesNotMatch(composerSource, /composer-menu-entry-label">\{t\("chat.reasoningLevel"\)\}/);
  assert.match(pickerSource, /\{thinkingMenuLevels\.length > 1 \? \(\s*<ThinkingSlider/);
  assert.doesNotMatch(pickerSource, /type="range"/);
  for (const name of ["slider", "slider-groove", "slider-range", "slider-particles", "slider-spark", "slider-burst", "slider-ticks", "slider-tick", "slider-thumbpos", "slider-thumbspring", "slider-thumb"]) {
    assert.ok(pickerSource.includes(`className="composer-thinking-${name}"`), name);
    assert.ok(stylesSource.includes(`.composer-thinking-${name}`), name);
  }
  assert.match(pickerSource, /role="slider"/);
  assert.match(pickerSource, /tabIndex=\{0\}/);
  assert.match(pickerSource, /aria-valuemin=\{0\}/);
  assert.match(pickerSource, /aria-valuemax=\{thinkingMenuLevels\.length - 1\}/);
  assert.match(pickerSource, /aria-valuenow=\{thinkingSliderValue\}/);
  assert.match(pickerSource, /aria-valuetext=\{formatLevel\(thinkingMenuLevels\[thinkingSliderValue\] \?\? thinkingLevel\)\}/);
  assert.match(composerSource, /const commitThinkingLevel = /);
  assert.match(composerSource, /if \(!\(await commitThinkingLevel\(level\)\)\) return;/);
  assert.match(pickerSource, /if \(level && level !== thinkingLevel\) void commitThinkingLevel\(level\);/);
  assert.match(pickerSource, /if \(!THINKING_SLIDER_KEYS\.has\(event\.key\)\) return;\s*event\.stopPropagation\(\);\s*event\.preventDefault\(\);/);
  for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"]) {
    assert.ok(pickerSource.includes(`"${key}"`), key);
  }
  assert.match(composerSource, /createLatestCommitQueue/);
  assert.match(composerSource, /thinkingQueueRef\.current\?\.invalidate\(\)/);
  assert.doesNotMatch(stylesSource, /\.composer-thinking-range\b|::-webkit-slider-(?:runnable-track|thumb)|::-moz-range-|\.composer-thinking-slider-(?:rail|track|sparks)\b|\.composer-thinking-spark\s*\{/);
  assert.doesNotMatch(composerSource, /thinkingMode|showThinkingMode|ThinkingSelectionMode|thinkingCommitChainRef/);
});

test("prototype geometry measures mounted tracks and closes the fill at the first stop", () => {
  assert.match(pickerSource, /const THUMB_PX = 26;/);
  assert.match(pickerSource, /const TRACK_PAD = 2;/);
  assert.match(pickerSource, /const thinkingInset = THUMB_PX \/ 2 \+ TRACK_PAD;/);
  assert.match(pickerSource, /Math\.max\(0, thinkingTrackWidth - thinkingInset \* 2\) \* thinkingSliderRatio/);
  assert.match(pickerSource, /new ResizeObserver\(measure\)/);
  assert.match(pickerSource, /observer\.observe\(node\)/);
  assert.match(pickerSource, /window\.requestAnimationFrame\(observe\)/);
  assert.match(pickerSource, /\}, \[open, view, thinkingLevelsKey\]\);/);
  assert.match(pickerSource, /const thinkingClip = thinkingSliderValue === 0\s*\? "inset\(0 100% 0 0 round 999px\)"/);
  assert.match(pickerSource, /thinkingTravel \+ THUMB_PX \/ 2 \+ TRACK_PAD/);
  assert.match(pickerSource, /thinkingFallbackLeft/);
  assert.match(pickerSource, /thinkingFallbackFill/);
  assert.equal((pickerSource.match(/clipPath: thinkingClip/g) ?? []).length, 2);
  assert.match(pickerSource, /const thinkingSliderValue = dragThinkingIndex \?\? thinkingSliderIndex;/);
  assert.match(stylesSource, /--track-h: 34px;/);
  assert.match(stylesSource, /--thumb: 26px;/);
  assert.match(stylesSource, /\[data-motion="drag"\]\s*\{\s*--motion-dur: 110ms;/);
  assert.match(stylesSource, /background-image: radial-gradient\(120% 180% at 0% 50%, #5b8cff 0%, #7c5cff 42%, #b45cff 74%, #ff6ec7 100%\)/);
  assert.match(stylesSource, /background: color-mix\(in oklab, var\(--ds-text-muted\) 16%, transparent\)/);
  const start = stylesSource.indexOf("/* Reasoning slider:");
  const end = stylesSource.indexOf("@media (prefers-reduced-motion: reduce)", start);
  const sliderCss = stylesSource.slice(start, end);
  assert.doesNotMatch(sliderCss, /--ds-accent/);
});

test("root slider announces a localized level without rendering stop labels", () => {
  const root = sliderSource;
  assert.doesNotMatch(root, /thinkingMenuLevels\.map\(\(level, index\) =>/);
  assert.match(pickerShellSource, /formatLevel=\{level => thinkingLevelDisplayName\(level, t\)\}/);
  assert.match(root, /aria-valuetext=\{formatLevel\(thinkingMenuLevels\[thinkingSliderValue\] \?\? thinkingLevel\)\}/);
  assert.match(root, /aria-valuemax=\{thinkingMenuLevels.length - 1\}/);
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
  // The icon was removed from the composer's model entry, so the label takes
  // the icon's place instead of leaving a gap.
  assert.doesNotMatch(composerSource, /<IconBot /);
  assert.doesNotMatch(composerSource, /IconBot,/);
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

test("the anchored menu appears at rest instead of sliding into its measured place", () => {
  // The surface is placed at the position its own measurement produced. An
  // entrance that translates or scales it therefore reads as the menu correcting
  // itself: the whole card slid up about 4px on the first open, and because later
  // opens reused the same cached position it only affected the first one.
  // A fade keeps the entrance without touching geometry.
  assert.match(
    stylesSource,
    /\.composer-model-thinking-menu\.is-open\s*\{[^}]*animation:\s*composer-menu-fade-in/,
  );
  assert.doesNotMatch(
    stylesSource,
    /\.composer-model-thinking-menu\.is-open\s*\{[^}]*animation:\s*composer-menu-in\b/,
  );
  assert.match(
    stylesSource,
    /@keyframes composer-menu-fade-in\s*\{[\s\S]*?opacity:\s*0;[\s\S]*?opacity:\s*1;/,
  );
  // The fade keyframes must not carry geometry either.
  const fade = stylesSource.match(/@keyframes composer-menu-fade-in\s*\{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.doesNotMatch(fade, /transform|translate|scale/);
});

test("Sticky provider headings keep the menu surface under hover and keyboard focus", () => {
  const heading = stylesSource.match(/\.composer-model-group-toggle\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(heading, /background:\s*var\(--ds-bg-popover\)/);
  for (const state of ["hover", "focus-visible"]) {
    const rule = stylesSource.match(new RegExp(`\\.composer-model-group-toggle:${state}[^{}]*\\{([^}]*)\\}`))?.[1] ?? "";
    assert.doesNotMatch(rule, /background(?:-color)?:/);
    assert.match(rule, /background-image:.*var\(--ds-bg-hover\)/);
  }
});
