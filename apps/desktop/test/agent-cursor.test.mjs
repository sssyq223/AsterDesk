import assert from 'node:assert/strict';
import test from 'node:test';
import {register} from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const {currentAgentCursor, setAgentAccentSource, setAgentCursorDark, onAgentCursorChanged} = await import('../electron/main/agent-accent.ts');

test('agent cursor follows literal bubble presets/custom colors and dark palette live', () => {
  const changes = []; const unsubscribe = onAgentCursorChanged(() => changes.push(currentAgentCursor()));
  setAgentAccentSource('pink');
  assert.deepEqual(currentAgentCursor(), {fill:'#FCECF5',stroke:'#000000'});
  setAgentAccentSource('#5ec0e8');
  assert.deepEqual(currentAgentCursor(), {fill:'#5EC0E8',stroke:'#000000'});
  setAgentCursorDark(true);
  assert.deepEqual(currentAgentCursor(), {fill:'#000000',stroke:'#FFFFFF'});
  setAgentCursorDark(false);
  assert.equal(currentAgentCursor().fill,'#5EC0E8');
  setAgentAccentSource('invalid');
  assert.deepEqual(currentAgentCursor(), {fill:'#000000',stroke:'#FFFFFF'});
  assert.equal(changes.length,5);
  unsubscribe(); setAgentAccentSource(undefined); assert.equal(changes.length,5);
});
