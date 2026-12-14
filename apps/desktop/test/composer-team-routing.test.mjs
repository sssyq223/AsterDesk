import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTeamMentions, teamMentionCandidates } from '../src/features/chat/composer/team-mentions.ts';
const members = ['Leader', '后端', 'Product Lead', 'Gone', 'same', 'same', 'a"b', 'all'].map((name, index) => ({
  id: String(index), name, sessionId: index === 3 ? null : 'session-' + index,
}));

test('leading mentions round-trip stable member IDs, deduplicate targets, and keep files and prose', () => {
  assert.deepEqual(parseTeamMentions(' @后端 @"Product Lead" @后端  check @Leader', members), {
    memberIds: ['1', '2'], body: 'check @Leader', ambiguous: false,
  });
  assert.deepEqual(parseTeamMentions('@Leader @src/foo.ts @后端', members), {
    memberIds: ['0'], body: '@src/foo.ts @后端', ambiguous: false,
  });
  for (const text of [' @src/foo.ts @后端', 'user@example.com @Leader', '@后端修复', '@"Product Lead', 'ping @后端']) {
    assert.deepEqual(parseTeamMentions(text, members), {memberIds: [], body: text, ambiguous: false});
  }
  assert.deepEqual(parseTeamMentions('@后端', members), {memberIds: ['1'], body: '', ambiguous: false});
});

test('ambiguous or stale names fail closed, broadcast excludes deleted sessions', () => {
  for (const text of ['@后端 @same review', '@Gone review']) {
    assert.deepEqual(parseTeamMentions(text, members), {memberIds: [], body: text, ambiguous: true});
  }
  assert.deepEqual(parseTeamMentions('@all @Leader review', members), {
    memberIds: ['0', '1', '2', '4', '5', '6', '7'], body: 'review', ambiguous: false,
  });
});

test('only unambiguous prefix recipients remain selectable and repeated mentions do not double dispatch', () => {
  assert.deepEqual(teamMentionCandidates('', members).map(m => m.name), ['Leader', '后端', 'Product Lead']);
  assert.deepEqual(teamMentionCandidates('@后端 ', members).map(m => m.name), ['Leader', 'Product Lead']);
  assert.equal(teamMentionCandidates('review ', members), null);
  assert.equal(teamMentionCandidates('@all ', members), null);
  assert.equal(teamMentionCandidates('@same ', members), null);
});
