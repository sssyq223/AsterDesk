import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { canPreviewExternalFile, externalPreviewTarget } = await import('../electron/main/session-file-preview.ts');
const { resolveChatFileRef } = await import('../electron/main/chat-ref-resolve.ts');
const { readOpenableFile } = await import('@asterdesk/host-runtime');

test('external preview checks backend metadata each time and fails closed', async () => {
  let mode = 'auto', fallback = 'auto';
  const calls = [];
  const call = async method => {
    calls.push(method);
    if (method === 'session.list') return { sessions: [{ id: 's1', permissionMode: mode }] };
    if (method === 'settings.get') return { defaultPermissionMode: fallback };
    throw Error('Unexpected history hydration');
  };
  assert.equal(await canPreviewExternalFile(call, undefined), false);
  assert.equal(await canPreviewExternalFile(call, 'missing'), false);
  assert.equal(await canPreviewExternalFile(call, 's1'), true);
  mode = 'ask';
  assert.equal(await canPreviewExternalFile(call, 's1'), false);
  mode = 'inherit';
  assert.equal(await canPreviewExternalFile(call, 's1'), true);
  fallback = 'ask';
  assert.equal(await canPreviewExternalFile(call, 's1'), false);
  assert.equal(await canPreviewExternalFile(async () => { throw Error('offline'); }, 's1'), false);
  assert.ok(!calls.includes('session.get'));
});

test('explicit external Chinese/@ file resolves and reads only with authorization', async () => {
  const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), 'external-preview-'));
  try {
    const external = join(dir, 'ERP-system', 'doc', '@模具项目管理开发日志');
    const scratch = join(dir, 'session-scratch');
    await mkdir(external, { recursive: true });
    await mkdir(scratch);
    const path = join(external, '10.24团队工作日报.txt');
    await writeFile(path, '四、审批流\n测试日报', 'utf8');
    assert.equal(await resolveChatFileRef(path, { scratch }), null);
    const match = await resolveChatFileRef(path, { scratch, allowExternalAbsolute: true });
    assert.equal(match.root, 'external');
    assert.equal(match.matchedBy, 'exact-absolute');
    assert.equal(match.absolutePath, await realpath(path));
    assert.equal((await resolveChatFileRef(path, { allowExternalAbsolute: true })).root, 'external');
    const target = await externalPreviewTarget(match.absolutePath);
    await assert.rejects(readOpenableFile(path, null, [scratch]));
    const result = await readOpenableFile(target.path, null, [scratch, target.root]);
    assert.match(JSON.stringify(result), /四、审批流/);
    assert.equal(await resolveChatFileRef('10.24团队工作日报.txt', { scratch, allowExternalAbsolute: true }), null);
    await writeFile(join(scratch, 'missing.txt'), 'wrong file');
    assert.equal(await resolveChatFileRef(join(external, 'missing.txt'), { scratch, allowExternalAbsolute: true }), null);
    assert.equal(await externalPreviewTarget(external), null);
    // "Show in folder" asks for a directory target; opening and previewing do not.
    assert.equal((await externalPreviewTarget(external, 'directory'))?.path, await realpath(external));
    assert.equal((await resolveChatFileRef(external, { scratch, allowExternalAbsolute: true }, 'directory'))?.root, 'external');
    assert.equal(await resolveChatFileRef(external, { scratch, allowExternalAbsolute: true }), null);
    assert.equal(await externalPreviewTarget('relative.txt'), null);
    assert.equal(await externalPreviewTarget('https://example.com/a.txt'), null);
    assert.equal(await externalPreviewTarget('\\\\.\\NUL'), null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
