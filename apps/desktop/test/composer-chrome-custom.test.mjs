import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const load = p => readFileSync(new URL(p, import.meta.url), 'utf8');

test('composer omits duplicate mode cycling while retaining permissions and slash commands', () => {
  const toolbar = load('../src/features/chat/composer/ComposerToolbar.tsx');
  assert.doesNotMatch(toolbar, /composer-mode-chip|nextMode\(|<ModeIcon/);
  assert.match(toolbar, /composer-permission/);
  const commands = load('../src/lib/commands.ts');
  for (const mode of ['agent', 'plan', 'goal']) assert.ok(commands.includes(`builtin.mode.${mode}`));
  assert.match(commands, /configureActiveSession/);
});

test('outer window does not mask its native corners with a second renderer clip', () => {
  const base = load('../src/styles/base.css');
  assert.doesNotMatch(base, /clip-path:\s*inset\(0 round/);
  assert.doesNotMatch(base, /border-radius:\s*var\(--ds-window-radius/);
});
