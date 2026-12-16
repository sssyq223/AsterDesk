import { useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { SidebarSection, SidebarSectionHeader, SidebarSectionToggle, SidebarSectionBody, SidebarSessionRow, SidebarSessionButton, SidebarSessionContent, SidebarProjectContent, ScrollingThreadTitle } from "@asterdesk/chat-ui";
import type { SidebarSnapshot, RacpSession } from "@asterdesk/shared";
import { sessionStateBadge } from "./session-state";
import "@asterdesk/chat-ui/sidebar.css";
import "../../chat-ui/src/typography.css";
import "./sidebar.css";

type Props = {
  snapshot: SidebarSnapshot | null; sessions: RacpSession[]; selected: string | null;
  onSelect(id: string): void; onDelete(id: string): void;
};
function Icon({ folder = false }: { folder?: boolean }) {
  return <svg className="thread-item-icon" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {folder ? <path d="M3 7V5a2 2 0 012-2h5l2 3h7a2 2 0 012 2v11a2 2 0 01-2 2H5a2 2 0 01-2-2V7z"/> : <path d="M21 11.5a8.4 8.4 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.4 8.4 0 01-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 01-.9-3.8 8.5 8.5 0 014.7-7.6 8.4 8.4 0 013.8-.9h.5a8.5 8.5 0 018 8v.5z"/>}
  </svg>;
}
function Sidebar({ snapshot, sessions, selected, onSelect, onDelete }: Props) {
  const [closed, setClosed] = useState<Set<string>>(() => new Set());
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const toggle = (set: Set<string>, key: string, update: (set: Set<string>) => void) => {
    const next = new Set(set); if (next.has(key)) next.delete(key); else next.add(key); update(next);
  };
  const byId = new Map(sessions.map(session => [session.id, session]));
  const matching = (id: string) => { const session = byId.get(id); return session && (!query || (session.title || "未命名会话").toLocaleLowerCase().includes(query.toLocaleLowerCase())); };
  const rows = (ids: string[], nested = false) => ids.filter(matching).map(id => {
    const session = byId.get(id)!;
    const badge = sessionStateBadge(session);
    return <SidebarSessionRow key={id} className={'thread-item' + (selected === id ? ' active' : '')} data-sidebar-session-row={id}
      status={badge ? <span className={'mobile-session-state ' + badge.kind} title={badge.label} aria-label={badge.label}>{badge.label}</span> : null}
      actions={session.personalAssistant ? null : <button type="button" className="mobile-row-delete" aria-label={'删除会话 ' + (session.title || '未命名会话')} onClick={() => onDelete(id)}>×</button>}>
      <SidebarSessionButton data-session-id={id} onClick={() => onSelect(id)} aria-current={selected === id ? 'page' : undefined}>
        <SidebarSessionContent icon={nested ? <span className="thread-item-icon-placeholder" aria-hidden /> : <Icon/>} title={<ScrollingThreadTitle title={session.title || '未命名会话'}/>} />
      </SidebarSessionButton>
    </SidebarSessionRow>;
  });
  const projectRows = (pinned: boolean) => snapshot?.projects.filter(p => p.pinned === pinned).map(project => {
    const expanded = !!query || open.has(project.key);
    if (query && !project.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()) && !project.sessionIds.some(matching)) return null;
    return <section className="sidebar-session-group project-group" key={project.key} data-sidebar-project-group={project.key}>
      <div className="sidebar-session-group-header">
        <button type="button" className="sidebar-session-group-title project-toggle" aria-expanded={expanded} onClick={() => toggle(open, project.key, setOpen)}>
          <SidebarProjectContent icon={<Icon folder/>} name={project.name}/>
        </button>
      </div>
      <div className="sidebar-session-group-body" hidden={!expanded}>{rows(project.sessionIds, true)}</div>
    </section>;
  });
  const section = (key: string, title: string, children: React.ReactNode) => <SidebarSection data-sidebar-section={key} aria-labelledby={'mobile-sidebar-' + key + '-label'}>
    <SidebarSectionHeader>
      <SidebarSectionToggle label={title} labelId={'mobile-sidebar-' + key + '-label'} aria-expanded={!closed.has(key)} aria-controls={'mobile-sidebar-' + key + '-content'} onClick={() => toggle(closed,key,setClosed)} icon={<svg className="sidebar-section-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={closed.has(key) ? 'm9 6 6 6-6 6' : 'm6 9 6 6 6-6'}/></svg>} />
    </SidebarSectionHeader>
    <SidebarSectionBody id={'mobile-sidebar-' + key + '-content'} hidden={closed.has(key)}>{children}</SidebarSectionBody>
  </SidebarSection>;
  return <div className="remote-sidebar-list">
    <input type="search" aria-label="搜索会话和项目" placeholder="搜索会话和项目" value={query} onChange={event => setQuery(event.target.value)}/>
    {!snapshot ? <p role="status" className="empty">等待桌面侧栏同步…</p> : <>
      {(snapshot.pinned.length > 0 || snapshot.projects.some(p => p.pinned)) && section('pinned','置顶',<>{rows(snapshot.pinned)}{projectRows(true)}</>)}
      {section('projects','项目',projectRows(false))}
      {section('sessions','会话',rows(snapshot.sessions))}
    </>}
  </div>;
}
const roots = new WeakMap<HTMLElement, Root>();
export function renderSidebar(element: HTMLElement, props: Props) {
  let root = roots.get(element); if (!root) { root = createRoot(element); roots.set(element, root); }
  flushSync(() => root.render(<Sidebar {...props}/>));
}

export { renderTranscript, renderInteractions, clearTranscript, getTranscriptClock, updateTranscriptClock, elapsedSeconds } from "./transcript";
export { renderQueuedPrompts } from "./queued-prompts";
export { renderThinkingSlider, clearThinkingSlider } from "./thinking-slider";
export { sessionActivityPreview } from "./session-preview";
export { orderSessions } from "./session-order";
export { groupHistoryTurns } from "./history";
export { createPairingScanner } from "./qr-scan";
/* The mobile client's own script is a template string, so anything it calls at
   runtime must hang off this bundle's global. Re-export the shared classifier
   instead of the client keeping a private 5-bucket heuristic. */
export { getToolAction } from "@asterdesk/chat-ui/transcript";
/* The appearance preset table is shared with the desktop renderer, so the client
   resolves bubble colours through this export instead of keeping a private copy. */
export { applyAppearanceColors } from "@asterdesk/shared/appearance-colors";

export { mountAssistant } from "./assistant";
