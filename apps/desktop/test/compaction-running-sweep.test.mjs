import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');
const [activity, turn, stylesheet, commands] = await Promise.all([
  read('../src/features/chat/transcript/ActivityGroup.tsx'),
  read('../src/features/chat/transcript/AssistantTurn.tsx'),
  read('../src/styles/chat-readability.css'),
  read('../../../packages/chat-ui/src/readability.css'),
]);

test('both compaction presentations apply the command sweep only while active', () => {
  assert.ok(activity.includes('className={`working-indicator-label${activity.phase === "compacting" ? " compaction-running-label" : ""}`}'));
  assert.ok(turn.includes('className={`transcript-compaction-copy transcript-compaction-label${mark.phase === "running" ? " compaction-running-label" : ""}`}'));
});

test('compaction reuses the real command animation and accessibility guards', () => {
  const rule = stylesheet.match(/@supports \(background-clip: text\)\s*\{\s*@media \(prefers-reduced-motion: no-preference\) and \(forced-colors: none\)\s*\{\s*\.thread-content \.run-activity-indicator \.compaction-running-label,\s*\.thread-content \.transcript-compaction-label\.compaction-running-label\s*\{([^}]+)\}/);
  assert.ok(rule, 'transparent animated ink requires clipping, motion and ordinary-color support');
  const animation = rule[1].match(/animation:\s*([^;]+);/)[1];
  assert.ok(commands.includes(`animation: ${animation};`), 'timing must match the command sweep');
  const name = animation.split(' ')[0];
  assert.ok(commands.includes(`@keyframes ${name}`), 'the animation must actually exist');
  assert.match(rule[1], /background-size: 260% 100%;/);
  assert.match(rule[1], /color: transparent;/);
});
