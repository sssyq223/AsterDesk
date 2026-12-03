import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const css = readFileSync(new URL('../../../packages/chat-ui/src/readability.css', import.meta.url), 'utf8');
const entry = readFileSync(new URL('../src/styles/globals.css', import.meta.url), 'utf8');
test('readability styles load after feature styles and before responsive rules', () => {
  assert.ok(entry.indexOf('./chat-readability.css') > entry.indexOf('./theme-overrides.css'));
  assert.ok(entry.indexOf('./chat-readability.css') < entry.indexOf('./responsive.css'));
});
test('chat readability uses scalable sizes and keeps transcript English typography unified', () => {
  assert.match(css, /font-size: var\(--text-base\)/);
  assert.match(css, /font-size: var\(--text-sm\)/);
  assert.match(css, /font-family: var\(--font-sans\)/);
  const runSummary = css.match(/\.thread-content \.tool-row-head\.is-run \.tool-row-summary\s*\{([^}]*)\}/)?.[1];
  assert.ok(runSummary, 'run summary typography rule');
  assert.match(runSummary, /font-family:\s*var\(--font-sans\)/);
  assert.doesNotMatch(runSummary, /font-family:\s*var\(--font-mono\)/);
  assert.doesNotMatch(css, /font-size:\s*\d+px/);
  // Run summaries are metadata, not activity state: they answer to their own
  // token so a theme can make them neutral while thinking keeps the tinted ink.
  // Execution ink and metadata ink are both neutral, so tool chrome does not read
  // as graphite blue next to plain `--ds-text-primary` prose. `--ds-info` and
  // `--ds-text-secondary` are the same blue-grey in light, so both leave the rank.
  assert.match(css, /--chat-tool-ink: var\(--ds-tool-meta-ink, var\(--ds-text-secondary\)\)/);
  assert.match(css, /--chat-tool-meta-ink: var\(--ds-tool-meta-ink, var\(--ds-text-secondary\)\)/);
  assert.match(css, /--chat-tool-heading: var\(--ds-tool-meta-ink, var\(--ds-text-secondary\)\)/);
  assert.match(css, /\.thread-content :is\(\.tool-row-name, \.tool-activity-label\)\s*\{[\s\S]*?color: var\(--chat-tool-meta-ink\);[\s\S]*?font-weight: var\(--font-weight-normal\)/);
  assert.match(css, /\.thread-content \.tool-row-name\.running\s*\{[\s\S]*?color: var\(--ds-text-muted\);/);
  assert.match(css, /\.thread-content \.tool-activity-label\s*\{[\s\S]*?font-weight: var\(--font-weight-normal\)/);
  assert.match(css, /\.tool-row-content\.is-error[\s\S]*color: var\(--ds-error\)/);
  assert.match(
    css,
    /\.thread-content \.tool-row-head :is\(\.tool-chip, \.tool-row-state,\s*\.tool-row-status, \.tool-row-diff-counts\.diff-counts\)\s*\{[^}]*font-family: var\(--font-sans\);[^}]*font-size: var\(--text-sm\);[^}]*line-height: var\(--leading-normal\);/,
  );
});

test('runtime phase colors and Markdown code sizes survive readability overrides', () => {
  assert.match(css, /\.thread-content \.run-activity-indicator \.working-indicator-label,[\s\S]*?\.thread-content \.run-activity-indicator \.working-elapsed\s*\{\s*color: inherit;/);
  assert.match(css, /\.thread-content \.prose-chat \.code-block pre code\s*\{\s*font-size: var\(--text-sm\);/);
});

test('chat typography keeps prose and activity rows aligned while code remains compact', () => {
  const tokens = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');
  assert.match(css, /\.thread-content \.prose-chat:not\(\.thinking-prose\)\s*\{[^}]*font-size: var\(--text-base\)/);
  assert.match(css, /\.thread-content \.thinking-prose\s*\{[^}]*font-size: var\(--text-base\)/);
  assert.match(css, /\.subagent-topology-node-summary\)\s*\{[^}]*font-size: var\(--text-base\)/);
  const typography = readFileSync(new URL('../../../packages/chat-ui/src/typography.css', import.meta.url), 'utf8');
  for (const [name, pixels] of [['base', 14], ['md', 13], ['sm', 12]]) {
    assert.ok(typography.includes(`--typography-${name}: ${pixels}px`));
    assert.ok(tokens.includes(`--text-${name}: calc(var(--typography-${name}) * var(--font-scale))`));
  }
  assert.doesNotMatch(css, /--font-scale\s*:/);
});

test('expanded edit diffs use the same body typography as the transcript', () => {
  assert.match(
    css,
    /\.thread-content \.tool-diff,[\s\S]*?\.thread-content \.tool-diff \.diff-line-text\s*\{[\s\S]*?font-family: var\(--font-sans\);[\s\S]*?font-size: var\(--text-base\);[\s\S]*?line-height: var\(--chat-reading-leading\);[\s\S]*?color: var\(--ds-text-primary\);/,
  );
});
