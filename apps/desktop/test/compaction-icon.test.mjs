import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const read = name => readFileSync(new URL(`../src/features/chat/transcript/${name}.tsx`, import.meta.url), 'utf8');
test('running and completed compaction share the same icon and size', () => {
  const running = read('ActivityGroup').match(/activity\.phase === "compacting" \? \([\s\S]*?(<Icon\w+ size=\{\d+\} \/>)/)?.[1];
  const completed = read('AssistantTurn').match(/className="transcript-compaction-icon"[\s\S]*?(<Icon\w+ size=\{\d+\} \/>)/)?.[1];
  assert.equal(completed, '<IconContextCompaction size={15} />');
  assert.equal(running, completed);
});
