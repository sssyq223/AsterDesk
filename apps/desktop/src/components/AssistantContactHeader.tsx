import { useState } from "react";
import { ListTodo, Brain } from "lucide-react";
import { UnifiedMemoryManager } from "./UnifiedMemoryManager";
import { useAppStore } from "../stores/app-store";
import { AssistantPanel } from "./AssistantPanel";

export function AssistantContactHeader() {
  const [tasksOpen, setTasksOpen] = useState(false);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const sessionId = useAppStore(s => s.activeSessionId);
  return <><header className="assistant-chat-contact" aria-label="私人助理">
    <h1>私人助理</h1>
    <button type="button" className="assistant-contact-tasks assistant-contact-memory" aria-label="助理记忆" title="助理记忆" onClick={() => setMemoryOpen(true)}><Brain size={18} /></button>
    <button type="button" className="assistant-contact-tasks" aria-label="任务与汇报" title="任务与汇报" onClick={() => setTasksOpen(true)}><ListTodo size={18} /></button>
  </header>{tasksOpen ? <AssistantPanel onClose={() => setTasksOpen(false)} /> : null}{memoryOpen && sessionId ? <UnifiedMemoryManager sessionId={sessionId} onClose={() => setMemoryOpen(false)} /> : null}</>;
}
