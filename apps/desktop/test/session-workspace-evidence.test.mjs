import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "vite";
import { summarizeSessionFileChanges } from "../src/lib/workspace-review.ts";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { collectSessionWorkspaceEvidence, findWorktreeRoot } = await import("../electron/main/session-workspace-evidence.ts");
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const browser = process.env.ASTERDESK_TEST_BROWSER ?? "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const modulePath = value => JSON.stringify(value.replaceAll("\\", "/"));
const hint = (path, additions = 4, deletions = 1) => ({ path, additions, deletions });
const stats = (additions = 4, deletions = 1) => ({ version: 1, complete: true, additions, deletions });
const message = (id, path, extra = {}) => ({
  id, role: "tool", content: "", createdAt: "2026-01-01T00:00:00Z",
  toolName: "Write", toolStatus: "success",
  toolResult: { details: { root: "external", path, changeStats: stats() } }, ...extra,
});

function fixture(t) {
  const directory = mkdtempSync(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "workspace-evidence-"));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const main = join(directory, "main repo 中文");
  const linked = join(directory, "linked old");
  const next = join(directory, "linked new");
  const scratch = join(directory, "scratch");
  mkdirSync(main); mkdirSync(scratch);
  const git = (...args) => execFileSync("git", ["-C", main, ...args], { encoding: "utf8", stdio: "pipe", windowsHide: true });
  git("init", "--quiet", "--initial-branch=main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--quiet", "--allow-empty", "-m", "Initial");
  git("worktree", "add", "--quiet", "-b", "task-old", linked);
  git("worktree", "add", "--quiet", "-b", "task-new", next);
  return { directory, main, linked, next, scratch, git };
}

test("new nonexistent files resolve to real main and linked Git roots with startup metadata", async t => {
  const { main, linked } = fixture(t);
  const file = join(linked, "not-created", "new.ts");
  assert.equal(existsSync(file), false);
  assert.deepEqual(findWorktreeRoot(file), { root: linked, kind: "worktree" });
  assert.deepEqual(findWorktreeRoot(join(main, "new.ts")), { root: main, kind: "project" });
  const subdir = join(linked, "apps"); mkdirSync(subdir);
  const result = await collectSessionWorkspaceEvidence([hint(file)], { startupPath: subdir });
  assert.equal(result.startupKind, "worktree");
  assert.equal(result.startupWorktreePath, linked);
  assert.equal(result.startupBranch, "task-old");
  assert.equal(result.worktrees.length, 1);
  assert.deepEqual(result.worktrees[0], {
    path: linked, repoRoot: main, present: true, files: 1, additions: 4, deletions: 1,
    branch: "task-old", head: result.startupHead, detached: undefined,
  });
});

test("duplicate absolute hints count a file once using its latest totals and recency", async t => {
  const { directory, linked, next } = fixture(t);
  const file = join(linked, "new.ts");
  const alias = process.platform === "win32" ? file.toUpperCase().replaceAll("\\", "/") : file;
  const result = await collectSessionWorkspaceEvidence([
    hint(file, 2, 1), hint(join(linked, "second.ts"), 3, 0),
    hint(join(next, "new.ts"), 6, 2), hint(alias, 7, 4),
    hint("relative.ts", 99, 99), hint(join(directory, "scratch.txt"), 99, 99),
  ]);
  assert.equal(result.worktrees.length, 2);
  const current = result.worktrees[0];
  assert.equal(current.path.toLowerCase(), linked.toLowerCase());
  assert.equal(current.files, 2);
  assert.equal(current.additions, 10);
  assert.equal(current.deletions, 4);
  assert.equal(result.worktrees[1].path, next);
});

test("removed Git worktrees leave no metadata or process-global inferred ownership", async t => {
  const { linked, main, git } = fixture(t);
  const touched = [hint(join(linked, "new.ts"))];
  assert.equal((await collectSessionWorkspaceEvidence(touched)).worktrees[0].repoRoot, main);
  git("worktree", "remove", "--force", linked);
  assert.equal(existsSync(join(linked, ".git")), false);
  assert.equal(git("worktree", "list", "--porcelain").includes(linked.replaceAll("\\", "/")), false);
  const result = await collectSessionWorkspaceEvidence(touched);
  assert.deepEqual(result.worktrees, [], "another caller cannot inherit an earlier session's ownership");
});

test("empty scratch sessions never inherit a repo and startup-only project sessions carry no fake writes", async t => {
  const { main, scratch, linked } = fixture(t);
  await collectSessionWorkspaceEvidence([hint(join(linked, "new.ts"))]);
  const empty = await collectSessionWorkspaceEvidence([], { startupPath: scratch });
  assert.equal(empty.startupKind, "non-project");
  assert.equal(empty.startupWorktreePath, undefined);
  assert.deepEqual(empty.worktrees, []);
  const project = await collectSessionWorkspaceEvidence([], { startupPath: main });
  assert.equal(project.startupKind, "project");
  assert.equal(project.startupWorktreePath, main);
  assert.equal(project.startupBranch, "main");
  assert.deepEqual(project.worktrees, []);
  assert.deepEqual((await collectSessionWorkspaceEvidence([])).worktrees, []);
});

test("real successful result envelopes preserve project edits and reject failed or scratch evidence", () => {
  const workspace = message("inside", "src/inside.ts", {
    toolResult: { details: { root: "workspace", path: "src/inside.ts", changeStats: stats(5, 2) } },
  });
  const result = summarizeSessionFileChanges([
    workspace, workspace,
    message("failed", "D:/repo/failed.ts", { toolStatus: "error" }),
    message("read", "D:/repo/read.ts", { toolName: "Read" }),
    message("scratch", "scratch.ts", { toolResult: { details: { root: "scratch", path: "scratch.ts" } } }),
  ], "D:/repo");
  assert.equal(result.fileCount, 1);
  assert.equal(result.files[0].root, "workspace");
  assert.equal(result.additions, 5);
  assert.equal(result.deletions, 2);
});

test("revisiting an already summarized file moves it after the other worktree's files", () => {
  const result = summarizeSessionFileChanges([
    message("a", "D:/old/a.ts"), message("b", "D:/new/b.ts"), message("c", "D:/old/a.ts"),
  ]);
  assert.deepEqual(result.files.map(file => file.path), ["D:/new/b.ts", "D:/old/a.ts"]);
  assert.equal(result.files[1].additions, 8);
});

test("production chip hooks preserve session ownership and refresh Git evidence in Chromium", {
  skip: !existsSync(browser), timeout: 90000,
}, async t => {
  const f = fixture(t);
  const oldFile = join(f.linked, "new.ts"), newFile = join(f.next, "new.ts");
  const old = [hint(oldFile)], both = [...old, hint(newFile)];
  f.git("branch", "--set-upstream-to=main", "task-old");
  // These are actual responses at each filesystem state, not invented Git metadata.
  const snapshots = {
    old: await collectSessionWorkspaceEvidence(old, { startupPath: f.scratch }),
    noStartupOld: await collectSessionWorkspaceEvidence(old),
    both: await collectSessionWorkspaceEvidence(both, { startupPath: f.scratch }),
    next: await collectSessionWorkspaceEvidence([hint(newFile)], { startupPath: f.scratch }),
    project: await collectSessionWorkspaceEvidence([hint(join(f.main, "src/inside.ts"), 5, 2)], { startupPath: f.main }),
    counts: await collectSessionWorkspaceEvidence([hint(oldFile, 12, 3)], { startupPath: f.scratch }),
    revisited: await collectSessionWorkspaceEvidence([hint(newFile), hint(oldFile, 8, 2)], { startupPath: f.scratch }),
  };
  f.git("worktree", "remove", "--force", f.next);
  snapshots.newRemoved = await collectSessionWorkspaceEvidence(both, { startupPath: f.scratch });
  f.git("worktree", "add", "--quiet", f.next, "task-new");
  f.git("worktree", "remove", "--force", f.linked);
  snapshots.oldRemoved = await collectSessionWorkspaceEvidence(both, { startupPath: f.scratch });
  f.git("worktree", "remove", "--force", f.next);
  snapshots.allRemoved = await collectSessionWorkspaceEvidence(both, { startupPath: f.scratch });
  assert.equal(snapshots.oldRemoved.worktrees.length, 1);
  assert.equal(snapshots.allRemoved.worktrees.length, 0);
  // Recreate the old path as an ordinary directory after Git removed its metadata.
  mkdirSync(f.linked);
  writeFileSync(oldFile, "ordinary file after reset");
  snapshots.reusedPath = await collectSessionWorkspaceEvidence([hint(oldFile)]);
  assert.deepEqual(snapshots.reusedPath.worktrees, []);

  const entry = join(f.directory, "entry.jsx"), api = join(f.directory, "api.js");
  const store = join(f.directory, "store.js"), i18n = join(f.directory, "i18n.js");
  writeFileSync(api, "export const api = { sessionWorkspaceEvidence: input => new Promise((resolve, reject) => globalThis.pending.push({input, resolve, reject})) };");
  writeFileSync(store, "export const useAppStore = select => select(globalThis.fixtureState);");
  writeFileSync(i18n, "export const useTranslation = () => ({t: (key, args) => (args?.defaultValue ?? key).replaceAll('{{count}}', String(args?.count ?? ''))});");
  writeFileSync(entry, `
import React, { act } from ${modulePath(require.resolve("react"))};
import { createRoot } from ${modulePath(require.resolve("react-dom/client"))};
import { ComposerWorktreeChip } from ${modulePath(join(root, "src/features/chat/composer/ComposerWorktreeChip.tsx"))};
const f = ${JSON.stringify({ ...f, git: undefined })};
const snapshots = ${JSON.stringify(snapshots)};
const oldFile = ${JSON.stringify(oldFile)}, newFile = ${JSON.stringify(newFile)};
` + String.raw`
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.pending = [];
globalThis.fixtureState = {activeSessionId:'a',selectingSessionId:null,sessionHistory:{}};
const results = [];
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const stats = (additions=4,deletions=1) => ({version:1,complete:true,additions,deletions});
const msg = (id,path,root='external',additions=4,deletions=1) => ({id,role:'tool',toolName:'Write',toolStatus:'success',
  toolResult:{details:{root,path,changeStats:stats(additions,deletions)}}});
const a = msg('a',oldFile), b = msg('b',newFile);
let app, scenarioId=0;
const sessionId = id => scenarioId+':'+id;
const render = async (messages,workspacePath=f.scratch,id='a') => {
  fixtureState.activeSessionId=sessionId(id);
  await act(async () => app.render(<ComposerWorktreeChip messages={messages} workspacePath={workspacePath} />));
};
const answer = async snapshot => {
  check(pending.length > 0, 'expected a fresh workspaceEvidence request');
  const call = pending.shift();
  await act(async () => call.resolve(snapshot));
  return call.input;
};
const reject = async () => {
  check(pending.length > 0, 'expected a request to reject');
  const call=pending.shift();
  await act(async()=>call.reject(Error('fixture Git lookup unavailable')));
};
const click = async () => {
  const chip=document.querySelector('.composer-worktree-chip');
  check(chip, 'chip must remain available to retry');
  await act(async()=>chip.click());
};
const name = () => document.querySelector('.composer-worktree-chip .composer-worktree-name')?.textContent;
const broken = () => document.querySelector('.composer-worktree-chip')?.classList.contains('is-broken');
const rows = () => [...document.querySelectorAll('.composer-worktree-row')];
async function scenario(title,run) {
  pending.length=0; scenarioId++; fixtureState.activeSessionId=sessionId('a');
  app=createRoot(document.getElementById('root'));
  try { await run(); results.push({title}); }
  catch(error) { results.push({title,error:String(error)}); }
  finally { await act(async()=>app.unmount()); }
}
(async()=>{
  await scenario('workspace-relative writes are sent as absolute evidence; failures and relative external paths stay out', async()=>{
    const inside=msg('inside','src/inside.ts','workspace',5,2);
    const failed={...msg('failed',oldFile),toolStatus:'error'};
    await render([inside,inside,failed,msg('relative','new.ts'),msg('scratch','temp.ts','scratch')],f.main);
    const input=await answer(snapshots.project);
    check(input.touched.length===1, 'only the successful workspace file belongs in the request: '+JSON.stringify(input));
    check(input.touched[0].path.replaceAll('\\','/') === (f.main+'/src/inside.ts').replaceAll('\\','/'), 'workspace paths must be absolute');
    check(name()==='main repo 中文', 'project write must render the actual repository');
    check(document.querySelector('.diff-count-add')?.textContent==='+5', 'project line counts must be visible');
  });
  await scenario('same-path line-count changes refresh and render new totals',async()=>{
    await render([a]); await answer(snapshots.old);
    await render([msg('a',oldFile,'external',12,3)]);
    const input=await answer(snapshots.counts);
    check(input.touched[0].additions===12, 'updated totals must reach main');
    check(document.querySelector('.diff-count-add')?.textContent==='+12', 'new additions must render');
    check(document.querySelector('.diff-count-del')?.textContent==='−3', 'new deletions must render');
  });
  await scenario('switch to a new tree and retain observed old ownership after git worktree remove',async()=>{
    await render([a]); await answer(snapshots.old);
    await render([a,b]); await answer(snapshots.oldRemoved);
    check(name()==='linked new' && !broken(), 'new live tree must be current');
    check(rows().length===1 && rows()[0].textContent.includes('linked old'), 'deleted old tree must remain in session history');
    check(rows()[0].querySelector('.is-broken'), 'deleted history must visibly carry missing state');
    const command={id:'remove-new',role:'tool',toolName:'Bash',toolStatus:'success',toolResult:{}};
    await render([a,b,command]); await answer(snapshots.allRemoved);
    check(name()==='linked new' && broken(), 'deleting newest tree must keep its known ownership as missing');
  });
  await scenario('removing the newest tree prefers a still-present observed tree',async()=>{
    await render([a,b]); await answer(snapshots.both);
    await render([a,b,{id:'remove',role:'tool',toolName:'Bash',toolStatus:'success'}]);
    await answer(snapshots.newRemoved);
    check(name()==='linked old' && !broken(), 'a live tree must precede a removed tree');
    check(rows().length===1 && rows()[0].textContent.includes('linked new') && rows()[0].querySelector('.is-broken'), 'removed newest tree must stay marked in history');
  });
  await scenario('revisiting an existing file selects its tree with deduplicated totals',async()=>{
    await render([a,b]); await answer(snapshots.both);
    await render([a,b,msg('again',oldFile)]); await answer(snapshots.revisited);
    check(name()==='linked old', 'latest successful write must select its tree');
    check(document.querySelector('.diff-count-add')?.textContent==='+8', 'repeated file edits accumulate without adding files');
    check(document.querySelector('.composer-worktree-meta')?.textContent.includes('1 个文件'), 'the same file counts once');
  });
  await scenario('popover reopening revalidates unchanged history after external removal',async()=>{
    await render([a]); await answer(snapshots.old);
    await act(async()=>document.querySelector('.composer-worktree-chip').click());
    await answer(snapshots.allRemoved);
    check(name()==='linked old' && broken(), 'reopening must revalidate presence without losing observed ownership');
  });
  await scenario('composer remounts preserve observed ownership only for the originating session',async()=>{
    await render([a]); await answer(snapshots.old);
    await act(async()=>app.unmount());
    app=createRoot(document.getElementById('root'));
    await render([a]); await answer(snapshots.allRemoved);
    check(name()==='linked old' && broken(), 'remount must retain observed ownership after metadata removal');
    check(!document.querySelector('.is-synced'), 'removed trees cannot claim their old upstream is synced');
    await act(async()=>app.unmount());
    app=createRoot(document.getElementById('root'));
    await render([a],f.scratch,'unobserved'); await answer(snapshots.allRemoved);
    check(name()==='scratch' && rows().length===0, 'remounted unrelated session cannot reuse path ownership');
  });
  await scenario('confirmed same-ID empty history clears removed ownership without a startup workspace',async()=>{
    await render([a],''); await answer(snapshots.noStartupOld);
    await render([a,msg('pending',oldFile,'external',1,0)],'');
    const stale=pending.shift(); check(stale, 'pre-reset lookup must be in flight');
    fixtureState.sessionHistory[sessionId('a')]={messageStart:0,hasMoreBefore:false};
    await render([],'');
    check(!document.querySelector('.composer-worktree-chip') && pending.length===0, 'confirmed empty reset has no chip or Git lookup');
    await act(async()=>stale.resolve(snapshots.noStartupOld));
    check(!document.querySelector('.composer-worktree-chip'), 'pre-reset reply must be cancelled');
    await render([msg('ordinary-after-reset',oldFile)],''); await answer(snapshots.reusedPath);
    check(!document.querySelector('.composer-worktree-chip'), 'ordinary file at the reused path cannot borrow pre-reset ownership');
  });
  await scenario('confirmed empty history invalidates same-ID ownership across Composer remounts',async()=>{
    await render([a],''); await answer(snapshots.noStartupOld);
    await act(async()=>app.unmount());
    fixtureState.sessionHistory[sessionId('a')]={messageStart:0,hasMoreBefore:false};
    app=createRoot(document.getElementById('root'));
    await render([],'');
    await act(async()=>app.unmount());
    app=createRoot(document.getElementById('root'));
    await render([msg('ordinary-after-remount',oldFile)],''); await answer(snapshots.reusedPath);
    check(!document.querySelector('.composer-worktree-chip'), 'empty remount must invalidate only this session cache');
  });
  await scenario('loading or partial empty history is not a confirmed reset',async()=>{
    await render([a],''); await answer(snapshots.noStartupOld);
    // Neither unknown window metadata nor a physical range with earlier rows proves a reset.
    await render([],'');
    await render([a],''); await answer(snapshots.reusedPath);
    check(name()==='linked old' && broken(), 'unknown empty projection must preserve observed ownership');
    fixtureState.sessionHistory[sessionId('a')]={messageStart:25,hasMoreBefore:true};
    await render([],'');
    await render([a],''); await answer(snapshots.reusedPath);
    check(name()==='linked old' && broken(), 'partial page cannot invalidate ownership');
    fixtureState.selectingSessionId=sessionId('a');
    fixtureState.sessionHistory[sessionId('a')]={messageStart:0,hasMoreBefore:false};
    await render([],'');
    check(!document.querySelector('.composer-worktree-chip') && pending.length===0, 'pending selection stays hidden');
    fixtureState.selectingSessionId=null;
    await render([a],''); await answer(snapshots.reusedPath);
    check(name()==='linked old' && broken(), 'temporary selection projection cannot clear the owner');
  });
  await scenario('partial nonempty pages preserve ownership across remount and later metadata removal',async()=>{
    await render([a,b]); await answer(snapshots.both);
    fixtureState.sessionHistory[sessionId('a')]={messageStart:25,hasMoreBefore:true};
    await render([b]); await answer(snapshots.next);
    check(name()==='linked new' && rows().length===0, 'partial page renders only its current evidence');
    await act(async()=>app.unmount());
    app=createRoot(document.getElementById('root'));
    await render([a,b]); await answer(snapshots.allRemoved);
    check(name()==='linked new' && broken(), 'newest observed owner survives metadata removal');
    check(rows().length===1 && rows()[0].textContent.includes('linked old'), 'returning page recovers the old owner after remount');
  });
  await scenario('partial empty pages with a startup path preserve ownership for returning writes',async()=>{
    await render([a]); await answer(snapshots.old);
    fixtureState.sessionHistory[sessionId('a')]={messageStart:25,hasMoreBefore:true};
    await render([]); await answer({...snapshots.allRemoved,worktrees:[]});
    check(name()==='scratch', 'empty partial projection must not invent visible writes');
    await render([a]); await answer(snapshots.allRemoved);
    check(name()==='linked old' && broken(), 'empty page must not erase confirmed ownership');
  });
  await scenario('complete nonempty history prunes ownership for removed records',async()=>{
    await render([a,b]); await answer(snapshots.both);
    fixtureState.sessionHistory[sessionId('a')]={messageStart:0,hasMoreBefore:false};
    await render([b]); await answer(snapshots.next);
    fixtureState.sessionHistory[sessionId('a')]={messageStart:25,hasMoreBefore:true};
    await render([a,b]); await answer(snapshots.allRemoved);
    check(name()==='linked new' && broken() && rows().length===0, 'authoritatively removed write cannot recover obsolete ownership');
  });
  await scenario('failed popover revalidation preserves scoped evidence and allows another retry',async()=>{
    await render([a]); await answer(snapshots.old);
    await click(); await reject();
    check(name()==='linked old' && !broken(), 'failed refresh must preserve the last successful evidence');
    await click(); await answer(snapshots.allRemoved);
    await click(); await answer(snapshots.allRemoved);
    check(name()==='linked old' && broken(), 'a later successful retry must update missing state');
  });
  await scenario('initial lookup failure stays empty and later retries never borrow another scope',async()=>{
    await render([a],''); await reject();
    check(!document.querySelector('.composer-worktree-chip'), 'first failure cannot invent evidence');
    await render([a,{id:'retry',role:'tool',toolName:'Bash',toolStatus:'success'}],'');
    await answer(snapshots.noStartupOld);
    check(name()==='linked old', 'a later trigger can recover from initial failure');
    await render([a],'','b'); await reject();
    check(!document.querySelector('.composer-worktree-chip'), 'failed destination scope cannot display source evidence');
    await render([a,{id:'retry-b',role:'tool',toolName:'Bash',toolStatus:'success'}],'','b');
    await answer(snapshots.reusedPath);
    check(!document.querySelector('.composer-worktree-chip'), 'destination retry cannot reuse source ownership');
  });
  await scenario('old session observations expire safely when the bounded renderer cache fills',async()=>{
    await render([a]); await answer(snapshots.old);
    for(let index=0;index<40;index++) {
      await render([b],f.scratch,'other-'+index); await answer(snapshots.next);
      check(name()==='linked new', 'each session resolves only its own tree');
    }
    await render([a]); await answer(snapshots.allRemoved);
    check(name()==='scratch' && rows().length===0, 'evicted ownership must remain unknown rather than borrow another session');
  });
  await scenario('session switches isolate retained ownership and cancel old responses even for identical inputs',async()=>{
    await render([a]); await answer(snapshots.old);
    fixtureState.selectingSessionId='b';
    await render([a],f.scratch,'b');
    check(!document.querySelector('.composer-worktree-chip') && pending.length===0, 'loading history cannot record outgoing evidence for the new owner');
    fixtureState.selectingSessionId=null;
    await render([a],f.scratch,'b');
    check(name()!=='linked old', 'old session evidence cannot paint in a new session');
    await answer(snapshots.allRemoved);
    check(name()==='scratch' && rows().length===0, 'new session cannot inherit removed ownership');
    await render([a],f.scratch,'a'); await answer(snapshots.allRemoved);
    check(name()==='linked old' && broken(), 'returning session retains only its own observed tree');
    await render([a,b],f.scratch,'a');
    const stale=pending.shift(); check(stale,'old request must be pending');
    await render([],f.scratch,'c'); await answer(snapshots.allRemoved);
    await act(async()=>stale.resolve(snapshots.both));
    check(name()==='scratch' && rows().length===0, 'late response cannot overwrite the destination session');
    fixtureState.activeSessionId=sessionId('empty');
    await act(async()=>app.render(<ComposerWorktreeChip messages={[]} />));
    check(!document.querySelector('.composer-worktree-chip'), 'empty scratch without startup has no repository chip');
    check(pending.length===0, 'empty scratch must not query or inherit a repository');
  });
  document.getElementById('results').textContent=JSON.stringify(results);
})().catch(error=>{document.getElementById('results').textContent=JSON.stringify({error:String(error),results});});
`);
  const bundle = await build({
    configFile: false, root, logLevel: "silent", esbuild: { jsx: "automatic" },
    plugins: [{ name: "isolated-worktree-boundaries", enforce: "pre", resolveId(source) {
      if (source.endsWith("/lib/api")) return api;
      if (source.endsWith("/stores/app-store")) return store;
      if (source === "react-i18next") return i18n;
    } }],
    resolve: { alias: [{ find: "react/jsx-runtime", replacement: require.resolve("react/jsx-runtime") }] },
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: { write: false, minify: false, lib: { entry, name: "WorktreeChip", formats: ["iife"] } },
  });
  const output = Array.isArray(bundle) ? bundle[0].output : bundle.output;
  const script = output.find(item => item.type === "chunk").code;
  const page = join(f.directory, "test.html");
  writeFileSync(page, `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><pre id="results"></pre><script>${script.replaceAll("</script", "<\\/script")}</script></body></html>`);
  const dom = execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", "--disable-background-networking",
    `--user-data-dir=${join(f.directory, "profile")}`, "--virtual-time-budget=10000", "--dump-dom", pathToFileURL(page).href,
  ], { encoding: "utf8", timeout: 60000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const raw = dom.match(/<pre id="results">([^<]+)<\/pre>/)?.[1];
  assert.ok(raw, "browser regression results missing");
  const results = JSON.parse(raw.replaceAll("&quot;", '"').replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<"));
  assert.ok(Array.isArray(results), JSON.stringify(results));
  assert.equal(results.length, 17);
  for (const result of results) await t.test(result.title, () => assert.equal(result.error, undefined, result.error));
});
