import { AssistantPersonaDialog } from "./AssistantPersonaDialog";
import { useAssistantWithdrawal } from "./AssistantWithdrawalDialog";
import { useState } from "react";
import { ListTodo, Brain, Undo2 } from "lucide-react";
import { UnifiedMemoryManager } from "./UnifiedMemoryManager";
import { useAppStore } from "../stores/app-store";
import { AssistantPanel } from "./AssistantPanel";

export function AssistantContactHeader() {
  const [tasksOpen, setTasksOpen] = useState(false);
  const [personaOpen, setPersonaOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const sessionId = useAppStore(s => s.activeSessionId);
  const messages = useAppStore(s => s.messages);
  const running = useAppStore(s => s.isRunning || !!(s.activeSessionId && s.runningSessions[s.activeSessionId]));
  const withdrawal = useAssistantWithdrawal(sessionId);
  const latestUser = messages.findLastIndex(m => m.role === "user");
  return <><header className="assistant-chat-contact" aria-label="私人助理">
    <span className="assistant-contact-spacer" aria-hidden="true" />
    <button type="button" className="assistant-contact-tasks assistant-contact-labeled" onClick={() => setPersonaOpen(true)} aria-label="编辑助理角色">角色</button>
    <button type="button" className="assistant-contact-tasks" disabled={running || latestUser < 0} aria-label="撤回最近一轮" title="撤回最近一轮（不撤销已执行操作）" onClick={withdrawal.request}><Undo2 size={18} /></button>
    {withdrawal.dialog}
    {personaOpen && <AssistantPersonaDialog onClose={() => setPersonaOpen(false)} />}
    <button type="button" className="assistant-contact-tasks assistant-contact-memory assistant-contact-labeled" aria-label="助理记忆" title="助理记忆" onClick={() => setMemoryOpen(true)}><Brain size={18} /><span>记忆</span></button>
    <button type="button" className="assistant-contact-tasks assistant-contact-labeled" aria-label="任务与汇报" title="任务与汇报" onClick={() => setTasksOpen(true)}><ListTodo size={18} /><span>任务</span></button>
  </header>{tasksOpen ? <AssistantPanel onClose={() => setTasksOpen(false)} /> : null}{memoryOpen && sessionId ? <UnifiedMemoryManager sessionId={sessionId} onClose={() => setMemoryOpen(false)} /> : null}</>;
}
