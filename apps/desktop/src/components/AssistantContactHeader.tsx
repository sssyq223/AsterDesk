import { useState } from "react";
import { ListTodo, Brain, Undo2 } from "lucide-react";
import { UnifiedMemoryManager } from "./UnifiedMemoryManager";
import { useAppStore } from "../stores/app-store";
import { AssistantPanel } from "./AssistantPanel";

export function AssistantContactHeader() {
  const [tasksOpen, setTasksOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const sessionId = useAppStore(s => s.activeSessionId);
  const messages = useAppStore(s => s.messages);
  const running = useAppStore(s => s.isRunning || !!(s.activeSessionId && s.runningSessions[s.activeSessionId]));
  const [rewinding, setRewinding] = useState(false);
  const [rewindError, setRewindError] = useState("");
  const latestUser = messages.findLastIndex(m => m.role === "user");
  const rewind = async () => {
    if (!sessionId || running || rewinding || latestUser < 0) return;
    if (!window.confirm("撤回最近一轮提问及其后回复？这只移除对话上下文，不会撤销任务、文件操作或已保存的记忆。请随后重新提问。")) return;
    setRewinding(true); setRewindError("");
    try {
      const current = useAppStore.getState();
      if (current.activeSessionId !== sessionId || current.isRunning || current.runningSessions[sessionId]) return;
      await current.withdrawAssistantRound(current.messages[latestUser].id);
    } catch (e) { setRewindError(String(e)); } finally { setRewinding(false); }
  };
  return <><header className="assistant-chat-contact" aria-label="私人助理">
    <span className="assistant-contact-spacer" aria-hidden="true" />
    <button type="button" className="assistant-contact-tasks" disabled={running || rewinding || latestUser < 0} aria-label="撤回最近一轮" title="撤回最近一轮（不撤销已执行操作）" onClick={() => void rewind()}><Undo2 size={18} /></button>
    {rewindError && <span role="alert">{rewindError}</span>}
    <button type="button" className="assistant-contact-tasks assistant-contact-memory" aria-label="助理记忆" title="助理记忆" onClick={() => setMemoryOpen(true)}><Brain size={18} /></button>
    <button type="button" className="assistant-contact-tasks" aria-label="任务与汇报" title="任务与汇报" onClick={() => setTasksOpen(true)}><ListTodo size={18} /></button>
  </header>{tasksOpen ? <AssistantPanel onClose={() => setTasksOpen(false)} /> : null}{memoryOpen && sessionId ? <UnifiedMemoryManager sessionId={sessionId} onClose={() => setMemoryOpen(false)} /> : null}</>;
}
