import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const here = (path) => readFileSync(new URL(`../src/styles/${path}`, import.meta.url), 'utf8');
const sessions = here('sessions.css');
const overlays = here('overlays.css');
const tokens = here('tokens.css');

// The unread numeral was invisible: the chip filled with --ds-accent but the
// digit asked for --ds-accent-foreground, which no theme ever defined, so it
// inherited body ink on top of a dark navy pill and read as one solid dot.
test('accent foreground token exists in both themes', () => {
  const base = /:root,\s*\n:root\[data-theme="dark"\]\s*\{([\s\S]*?)\n\}/.exec(tokens)?.[1];
  const light = /:root\[data-theme="light"\]\s*\{([\s\S]*?)\n\}/.exec(tokens)?.[1];
  assert.match(base, /--ds-accent-foreground:\s*var\(--gray-1000\);/);
  assert.match(light, /--ds-accent-foreground:\s*var\(--gray-0\);/);
});

test('sidebar unread numeral is a compact chip with readable ink', () => {
  const badge = /\.sidebar-assistant-entry \.assistant-report-unread\s*\{([^}]+)\}/.exec(sessions)?.[1];
  assert.ok(badge, 'badge rule missing');
  assert.match(badge, /background:\s*var\(--ds-accent\);/);
  assert.match(badge, /color:\s*var\(--ds-accent-foreground\);/);
  // A 16px chip keeps the numeral beside 13px row labels instead of reading as
  // a large dot, and `line-height: 1` centers the digit in its own box.
  assert.match(badge, /height:\s*16px;/);
  assert.match(badge, /min-width:\s*16px;/);
  assert.match(badge, /line-height:\s*var\(--leading-none\);/);
  assert.match(tokens, /--leading-none:\s*1;/);
});

// The toast row is top-aligned, so vertical padding pushed the action label
// below the sentence it belongs to. The label now occupies exactly one text
// line box and centers the glyph itself.
test('toast action sits on the message first line', () => {
  const action = /\.toast-action\s*\{([^}]+)\}/.exec(overlays)?.[1];
  assert.ok(action, 'toast action rule missing');
  assert.match(action, /padding:\s*0 8px;/);
  assert.match(action, /height:\s*calc\(var\(--text-md\) \* var\(--leading-compact-plus\)\);/);
  assert.match(action, /align-items:\s*center;/);
  assert.doesNotMatch(action, /padding:\s*4px/);
});
