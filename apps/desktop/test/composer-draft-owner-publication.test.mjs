import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import vm from 'node:vm';

// Execute the production owner-switch effect with deferred React state setters:
// attachment effects in the same commit must already see the new owner's refs.
const source = readFileSync(new URL('../src/features/chat/composer/hooks/useComposerDraft.ts', import.meta.url), 'utf8');
const start = source.indexOf('    const previousKey = draftKeyRef.current;');
const end = source.indexOf('\n  }, [draftKey,', start);
assert.ok(start > 0 && end > start);
const effect = ts.transpileModule(`(() => {${source.slice(start, end)}\n})()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('draft owner switch publishes text and attachments before later commit effects', () => {
  const failed = { path: 'pending://clipboard/failed', name: 'image.png' };
  const drafts = new Map([
    ['a', { text: 'draft A', fileReferences: [failed] }],
    ['b', { text: 'draft B', fileReferences: [] }],
  ]);
  const key = { current: 'a' }, text = { current: 'draft A' }, refs = { current: [failed] };
  const persisted = [];
  for (const next of ['b', 'a']) {
    const previous = key.current;
    const pendingStates = [];
    vm.runInNewContext(effect, {
      editRevision: { current: 0 }, composerSuggestion: { draftRevision: () => 0 },
      draftKeyRef: key, valueRef: text, fileReferencesRef: refs,
      referenceByTokenRef: { current: new Map() }, composingRef: { current: false },
      pendingEditorCaretRef: { current: null }, ref: { current: null },
      detachImageTokens(text, references, caret) { return { text, references, caret }; },
      setComposing() {},
      draftKey: next, referenceSessionId: next, HOME_DRAFT_KEY: 'home',
      invalidatePromptEnhancement() {}, flushScheduledHomeDraftAdopt() {},
      persistDraft(owner) { persisted.push({ owner, text: text.current, refs: refs.current }); },
      readComposerDraft(owner) { return drafts.get(owner); },
      createFileReferenceFromSnapshot(ref, owner) { return { ...ref, sessionId: owner }; },
      setValue(value) { pendingStates.push(value); },
      setFileReferences(value) { pendingStates.push(value); },
      setCursor() {}, clearUndoHistory() {},
    });
    assert.equal(key.current, next);
    assert.equal(text.current, drafts.get(next).text);
    assert.deepEqual(Array.from(refs.current, r => r.path), drafts.get(next).fileReferences.map(r => r.path));
    assert.equal(persisted.at(-1).owner, previous);
    assert.equal(persisted.at(-1).text, drafts.get(previous).text);
    assert.equal(pendingStates.length, 2, 'state publication is queued, not needed for coherent refs');
  }
  assert.equal(refs.current[0].path, failed.path, 'switching back keeps the failed attachment eligible for retry');
});

const workspaceStart = source.indexOf('    const ownerChanged = workspaceOwnerRef.current !== draftKey;');
const workspaceEnd = source.indexOf('\n  }, [workspacePath, draftKey]', workspaceStart);
assert.ok(workspaceStart > 0 && workspaceEnd > workspaceStart);
const workspaceEffect = ts.transpileModule(`(() => {${source.slice(workspaceStart, workspaceEnd)}\n})()`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

test('restoring another workspace owner never cleans its references or reads the outgoing editor', () => {
  const owner = { current: 'a' };
  vm.runInNewContext(workspaceEffect, {
    workspaceOwnerRef: owner, draftKey: 'b',
    get fileReferencesRef() { throw new Error('must not clean restored owner'); },
  });
  assert.equal(owner.current, 'b');
});

test('workspace cleanup retains pending files and still removes local workspace references', () => {
  const pending = { path: 'pending://clipboard/file', token: 'p' };
  const scratch = { path: 'scratch/file' };
  const local = { path: 'local/file' };
  let kept;
  vm.runInNewContext(workspaceEffect, {
    workspaceOwnerRef: { current: 'a' }, draftKey: 'a',
    fileReferencesRef: { current: [pending, scratch, local] },
    isPersistedScratchReference: path => path.startsWith('scratch/'),
    setFileReferences(value) { kept = value; },
  });
  assert.deepEqual(Array.from(kept, r => r.path), [pending.path, scratch.path]);
});
