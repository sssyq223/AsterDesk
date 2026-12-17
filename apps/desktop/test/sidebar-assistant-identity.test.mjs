import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';
register(new URL('./helpers/ts-import-hooks.mjs', import.meta.url));
const { assistantIdentityIds, ordinarySidebarSessions } = await import('../src/lib/sidebar-assistant-identity.ts');

test('only registered assistant identities are hidden, never workers or same-title ordinary chats', () => {
 const sessions=[
  {id:'assistant',title:'Personal assistant',projectPath:null},
  {id:'legacy-assistant',projectPath:'D:/project',pinned:true,archivedAt:123},
  {id:'worker',projectPath:null},
  {id:'project-worker',projectPath:'D:/project'},
  {id:'same-title',title:'Personal assistant',projectPath:null},
 ];
 const ids=assistantIdentityIds({primarySessionId:'assistant',sessions:[{sessionId:'assistant'},{sessionId:'legacy-assistant'}]});
 assert.deepEqual(ordinarySidebarSessions(sessions,ids).map(s=>s.id),['worker','project-worker','same-title']);
 assert.equal(sessions.length,5,'presentation must not delete stored sessions');
});

test('primary identity is hidden even if the snapshot list is temporarily incomplete', () => {
 const ids=assistantIdentityIds({primarySessionId:'assistant',sessions:[]});
 assert.deepEqual(ordinarySidebarSessions([{id:'assistant'},{id:'worker'}],ids),[{id:'worker'}]);
 assert.deepEqual([...assistantIdentityIds({sessions:[]})],[]);
});

test('all sidebar groups and context menu share identity filtering; stale delete is guarded', () => {
 const source=readFileSync(new URL('../src/components/Sidebar.tsx',import.meta.url),'utf8');
 assert.ok(source.includes('ordinarySidebarSessions(sessions, assistantSessionIds)'));
 assert.ok(source.includes('[sessions, assistantSessionIds, showArchived, sessionMeta, t]'));
 assert.ok(source.includes('const assistantSessionIds = useAssistantSessionIds()'));
 assert.ok(!source.includes('setAssistantSessionIds'));
 assert.ok(source.includes('invalidateAssistantSessionIds()'));
 assert.match(source,/const session = sessionMenu\s*\? filtered\.find/);
 assert.match(source,/const deleteSession = async[^]*?closeMenus\(\);\s*if \(assistantSessionIds\.has\(session\.id\)\) return;/);
 assert.match(source,/const requestDeleteSession =[^]*?if \(assistantSessionIds\.has\(session\.id\)\)/);
});
