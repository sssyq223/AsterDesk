import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const preview = await import('../electron/main/session-file-preview.ts');

test('plan preview uses its session project, never the selected window project', async () => {
  const calls = [];
  const call = async (method, params) => {
    calls.push([method, params]);
    if (method === 'session.list') return { sessions: [{ id: 'a', projectPath: 'D:/project-a' }] };
    throw new Error('unexpected call');
  };
  assert.equal(await preview.planPreviewRoot(call, '.pi/plan/proposal.md', 'a'), 'D:/project-a');
  assert.deepEqual(calls.map(([method]) => method), ['session.list']);
});

test('projectless Goal preview uses the host-owned session scratch path', async () => {
  const call = async (method, params) => {
    if (method === 'session.list') return { sessions: [{ id: 'a', projectPath: null }] };
    assert.equal(method, 'session.getScratchPath');
    assert.deepEqual(params, { sessionId: 'a' });
    return { path: 'C:/data/scratch/a' };
  };
  assert.equal(await preview.planPreviewRoot(call, '.pi/goal/contract.md', 'a'), 'C:/data/scratch/a');
});

test('unknown sessions and failed root lookup fail closed', async () => {
  await assert.rejects(preview.planPreviewRoot(async () => ({ sessions: [] }), '.pi/plan/a.md', 'missing'));
  await assert.rejects(preview.planPreviewRoot(async () => { throw Error('offline'); }, '.pi/plan/a.md', 'a'), /offline/);
});

test('only exact checkpoint paths get session-rooted access', async () => {
  const call = async () => { throw Error('must not look up unrelated paths'); };
  for (const path of ['README.md', '.pi/plan/../secret.md', '.pi/plan/nested/a.md', '.pi/plan/a.txt', '/.pi/plan/a.md']) {
    assert.equal(await preview.planPreviewRoot(call, path, 'a'), null);
  }
  assert.equal(await preview.planPreviewRoot(call, '.pi/plan/a.md', undefined), null);
});
