export const state = {
  activeSessionId: 'team', retainedSessionIds: ['team'], page: 'chat',
  sessions: [{ id: 'team', kind: 'team' }, { id: 'ordinary' }],
};
export const useAppStore = select => select(state);
useAppStore.getState = () => state;
const subscribe = () => () => {};
export const api = {
  onSessionsChanged: subscribe, onAgentEvent: subscribe,
  getTeamConversation: async id => ({ team: {
    id, entries: [], members: [
      { id: 'a', name: 'Leader', sessionId: id },
      { id: 'b', name: 'Product Lead', role: 'Design', sessionId: 'b' },
      { id: 'c', name: '后端', sessionId: 'c' },
      { id: 'd', name: 'Gone', sessionId: null },
    ],
  } }),
  fsIndex: async () => ({ entries: [{kind: 'file', path: 'src/web.ts'}], truncated: false }),
  composerCommands: async () => ({commands: [{kind: 'skill', name: 'review', title: 'Review'}]}),
};
