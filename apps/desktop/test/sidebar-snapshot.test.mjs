import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { register } from "node:module";
import { tmpdir } from "node:os";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { configureSidebarSnapshot, publishSidebarSnapshot, readSidebarSnapshot } = await import("../electron/main/sidebar-snapshot.ts");
test("sidebar publication validates, hashes paths, serializes writes, and restores the last desktop view", async () => {
 const dir=await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(),"sidebar-state-"));
 try {
  configureSidebarSnapshot(dir);
  assert.equal(await readSidebarSnapshot(),null);
  const first={version:1,pinned:['s1'],projects:[{key:'D:/private/worktree',name:'Goal',pinned:false,sessionIds:['s2']}],sessions:[]};
  await assert.rejects(publishSidebarSnapshot({...first,extra:'rejected'}),/Invalid sidebar/);
  await publishSidebarSnapshot(first);
  const stored=await readSidebarSnapshot();
  assert.match(stored.projects[0].key,/^[a-f0-9]{64}$/);
  assert.equal(stored.projects[0].name,'Goal');
  assert.equal((await readFile(join(dir,'sidebar-view-v1.json'),'utf8')).includes('D:/private'),false);
  configureSidebarSnapshot(dir);
  assert.deepEqual(await readSidebarSnapshot(),stored);
  await Promise.all([publishSidebarSnapshot(first),publishSidebarSnapshot({...first,projects:[]})]);
  configureSidebarSnapshot(dir);
  assert.deepEqual((await readSidebarSnapshot()).projects,[]);
 } finally { await rm(dir,{recursive:true,force:true}); }
});
