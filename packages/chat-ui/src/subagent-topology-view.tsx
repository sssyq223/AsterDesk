import { useId, type ReactNode } from "react";

/** Shared topology geometry; each host supplies its task rows and localized copy. */
export function SubagentTopologyView({ coordinator, summary, label, children }: {
  coordinator: string; summary: string; label: string; children: ReactNode;
}) {
  const labelId = useId();
  return <section className="subagent-topology" aria-labelledby={labelId}>
    <div className="subagent-topology-root">
      <span className="subagent-topology-root-icon" aria-hidden>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="5" /><circle cx="12" cy="12" r="1" /></svg>
      </span>
      <span className="subagent-topology-root-copy"><strong id={labelId}>{coordinator}</strong><span>{summary}</span></span>
    </div>
    <span className="subagent-topology-connector" aria-hidden />
    <div className="subagent-topology-agents" role="list" aria-label={label}>{children}</div>
  </section>;
}
