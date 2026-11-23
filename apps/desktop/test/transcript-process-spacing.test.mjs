import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const shell = readFileSync(new URL('../src/styles/chat-shell.css', import.meta.url), 'utf8');
const messages = readFileSync(new URL('../../../packages/chat-ui/src/messages.css', import.meta.url), 'utf8');

test('empty runtime phase hides only the phase, not the clock-to-prose spacing', () => {
  const rules = [...shell.matchAll(/\.turn-process\[data-phase-empty="true"\]\s*\{([^}]+)\}/g)];
  assert.ok(rules.length);
  for (const [, body] of rules) {
    assert.match(body, /gap:\s*var\(--chat-transcript-row-gap, 8px\);/);
    assert.doesNotMatch(body, /gap:\s*0(?:px)?\s*;/);
  }
  assert.match(shell, /\.turn-process > \.turn-process-runtime-phase\[data-phase-empty="true"\],[\s\S]*?\{[^}]*display:\s*none;/);
  assert.match(messages, /\.turn-process\s*\{[^}]*gap:\s*var\(--chat-transcript-row-gap, 8px\);/);
  assert.match(messages, /\.turn-process-body\s*\{[^}]*gap:\s*var\(--chat-transcript-row-gap, 8px\);/);
});
