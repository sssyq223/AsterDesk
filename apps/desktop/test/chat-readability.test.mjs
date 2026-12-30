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
  assert.match(css, /\.thread-content \.tool-row-name\.running\s*\{[\s\S]*?color: var\(--chat-tool-meta-ink\);/);
  assert.match(css, /\.thread-content \.tool-activity-thinking-summary\s*\{[\s\S]*?color: var\(--chat-tool-meta-ink\);/);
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

test('every runtime status row takes its tone from one variable', () => {
  // Running, completed, tool, thinking and reconnect rows used to answer to
  // `--ds-text-secondary`, `--ds-info` and `--ds-tool-meta-ink` independently.
  // `--ds-info` and `--ds-text-secondary` are the same blue-grey in the light
  // ramp, so a fix applied to one rule left the next row graphite blue -- which
  // happened three times. They now share `--chat-status-ink`, and the phases that
  // need a tone re-declare that variable instead of hard-coding a palette step.
  assert.match(css, /--chat-status-ink: var\(--ds-tool-meta-ink, var\(--ds-text-secondary\)\)/);

  const messages = readFileSync(
    new URL('../../../packages/chat-ui/src/messages.css', import.meta.url),
    'utf8',
  );
  const phaseRules = [...messages.matchAll(/--chat-status-ink:\s*([^;]+);/g)].map((m) =>
    m[1].trim(),
  );
  // The neutral declaration plus the two tinted phases; nothing else may paint a
  // status row.
  const unique = [...new Set(phaseRules)].sort();
  assert.deepEqual(unique, [
    'var(--ds-purple)',
    'var(--ds-tool-meta-ink, var(--ds-text-secondary))',
    'var(--ds-warning)',
  ]);

  // A status selector must not paint itself from the raw palette again.
  const statusSelectors = /\.(?:run-activity-indicator|working-indicator|tool-activity-(?:label|preview)|tool-row-(?:agent|body|content|thinking-preview))[^{]*\{[^}]*\}/g;
  for (const block of messages.match(statusSelectors) ?? []) {
    assert.doesNotMatch(
      block,
      /(?:^|[^-])color:\s*var\(--ds-(?:text-secondary|info)\)/,
      `status row painted from the raw palette instead of --chat-status-ink:\n${block}`,
    );
  }
});

test('the compaction row speaks with the same ink as every other status row', () => {
  // The live compaction phase and the compaction checkpoint row say the same
  // sentence. The phase row answers to `--chat-status-ink`; the checkpoint row
  // kept `--ds-text-muted`, the blue-grey ramp step, so the same line changed
  // colour as soon as the phase ended and a compaction mark took over. The row
  // and its icon now inherit that one variable too.
  const messages = readFileSync(
    new URL('../../../packages/chat-ui/src/messages.css', import.meta.url),
    'utf8',
  );
  const row = messages.match(/\.transcript-compaction-row\s*\{([^}]*)\}/)?.[1];
  assert.ok(row, 'compaction row rule');
  assert.match(row, /color:\s*var\(--chat-status-ink\);/);
  assert.doesNotMatch(
    row,
    /color:\s*var\(--ds-text-(?:muted|secondary|info)\);/,
    'the compaction row fell back to the blue-grey palette step',
  );
  // The icon must not restate a palette step of its own: it rides the row.
  const icon = messages.match(/\.transcript-compaction-icon\s*\{([^}]*)\}/)?.[1];
  assert.ok(icon, 'compaction icon rule');
  assert.match(icon, /color:\s*inherit;/);
});

test('the delegate tone dot centres on the text ink instead of a hand-tuned pixel', () => {
  // The dot is a 5px empty inline-block, so its own centre sits
  // `vertical-align + height / 2` above the baseline. CJK ink at 14px measures
  // 11px above and 1px below the baseline, putting the optical middle 5px up; a
  // bare `vertical-align: 1.5px` therefore seated the dot 1px low, and the value
  // had been eyeballed against one font size. An em-relative offset keeps the
  // centre on the ink for every size `--font-scale` can produce.
  const messages = readFileSync(
    new URL('../../../packages/chat-ui/src/messages.css', import.meta.url),
    'utf8',
  );
  const dot = messages.match(/\.subagent-status-name::before\s*\{([^}]*)\}/)?.[1];
  assert.ok(dot, 'delegate tone dot rule');
  const align = dot.match(/vertical-align:\s*([^;]+);/)?.[1]?.trim();
  assert.ok(align, 'the dot declares its own vertical alignment');
  assert.match(
    align,
    /calc\(\s*[\d.]+em\s*-\s*var\(--subagent-dot-size\)\s*\/\s*2\s*\)/,
    `dot alignment has to be em- and size-relative, got: ${align}`,
  );
  // One source of truth for the size, so the formula cannot drift from the box.
  assert.match(dot, /--subagent-dot-size:\s*\d+px;/);
  assert.match(dot, /width:\s*var\(--subagent-dot-size\);/);
  assert.match(dot, /height:\s*var\(--subagent-dot-size\);/);
  assert.doesNotMatch(dot, /vertical-align:\s*[\d.]+px;/);
});

test('subagent waiting rows and secondary text ramps stay neutral gray without blue cast', () => {
  const messages = readFileSync(
    new URL('../../../packages/chat-ui/src/messages.css', import.meta.url),
    'utf8',
  );
  const tokens = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');

  for (const selector of ['.subagent-status-base', '.subagent-status-action']) {
    const body = messages.match(new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`))?.[1];
    assert.ok(body, `${selector} rule missing`);
    assert.match(body, /color:\s*var\(--chat-tool-meta-ink, var\(--ds-tool-meta-ink\)\);/);
  }

  const assertNeutralHex = (label, value) => {
    const hex = value.match(/^#([0-9a-f]{6})$/i)?.[1];
    if (!hex) return;
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    assert.ok(r === g && g === b, `${label} must be neutral gray, got ${value}`);
  };

  for (const selector of [
    ':root[data-theme="light"]',
    ':root[data-wallpaper-polarity="dark"]',
    ':root[data-wallpaper-polarity="light"]',
  ]) {
    const start = tokens.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `${selector} block missing`);
    const block = tokens.slice(start, tokens.indexOf('}', start));
    for (const token of ['--ds-text-secondary', '--ds-text-muted', '--ds-text-faint']) {
      const value = block.match(new RegExp(`${token}:\\s*([^;]+);`))?.[1]?.trim();
      assert.ok(value, `${selector} missing ${token}`);
      assertNeutralHex(`${selector} ${token}`, value);
    }
  }
});
