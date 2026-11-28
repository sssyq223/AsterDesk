import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const composer = readFileSync(new URL('../src/styles/composer.css', import.meta.url), 'utf8');
const queuedPrompts = readFileSync(new URL('../../../packages/chat-ui/src/queued-prompts.css', import.meta.url), 'utf8');
const messages = readFileSync(new URL('../../../packages/chat-ui/src/messages.css', import.meta.url), 'utf8');
const tokens = readFileSync(new URL('../src/styles/tokens.css', import.meta.url), 'utf8');

test('floating composer paints an opaque background including its queue gaps', () => {
  const dock = /\.composer-dock-docked\s*\{([^}]+)\}/.exec(composer)?.[1];
  assert.ok(dock);
  assert.match(dock, /background:\s*var\(--ds-bg-primary\)/);
  assert.match(dock, /z-index:\s*20/);
  assert.doesNotMatch(dock, /transparent|gradient/);
  assert.doesNotMatch(messages, /\.composer-dock-docked\s*\{/);
});

test('queue has a single surface owner using a defined opaque theme token', () => {
  const rules = [...`${composer}\n${queuedPrompts}`.matchAll(/\.composer-queued-prompts\s*\{([^}]+)\}/g)];
  assert.equal(rules.length, 1);
  assert.match(rules.at(-1)[1], /background:\s*var\(--ds-bg-elevated-opaque(?:\s*,[^)]+)?\)/);
  assert.match(tokens, /--ds-bg-elevated-opaque\s*:/);
  assert.doesNotMatch(rules.at(-1)[1], /--ds-bg-app/);
});
