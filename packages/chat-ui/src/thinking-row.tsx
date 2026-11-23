import type { ReactNode, Ref } from "react";
import { Sparkles, ChevronRight } from "lucide-react";

/** Host-owned disclosure state keeps search and scroll anchoring intact. */
export function ThinkingRowView({ open, streaming, detailsId, titleRef, label, toggleLabel, onToggle, icon, caret, preview, children }: {
  open: boolean; streaming: boolean; detailsId: string; titleRef?: Ref<HTMLButtonElement>;
  label: ReactNode; toggleLabel: string; onToggle(): void; icon?: ReactNode; caret?: ReactNode;
  preview?: ReactNode; children: ReactNode;
}) {
  return <div className={`tool-row thinking ${open ? "open" : ""}`}>
    <button type="button" ref={titleRef} className="tool-row-header" aria-expanded={open}
      aria-controls={detailsId} aria-label={toggleLabel} onClick={onToggle}>
      <span className="tool-row-icon">{icon ?? <Sparkles size={15} aria-hidden />}</span>
      <span className={`tool-row-name ${streaming ? "running" : ""}`}>{label}</span>
      <span className="tool-row-caret" aria-hidden>{caret ?? <ChevronRight size={12} />}</span>
    </button>
    {!open && preview ? <div className="tool-row-thinking-preview">{preview}</div> : null}
    {open ? <div className="tool-row-body" id={detailsId}>{children}</div> : null}
  </div>;
}
