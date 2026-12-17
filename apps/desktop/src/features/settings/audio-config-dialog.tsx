import { useEffect, useRef, type ReactNode } from "react";

/** Native modal owns focus trapping, Escape and focus restoration. */
export function AudioConfigDialog({ open, busy, title, onClose, children, footer }: {
  open: boolean; busy: boolean; title: string; onClose: () => void;
  children: ReactNode; footer: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
    return () => { if (dialog.open) dialog.close(); };
  }, [open]);
  return <dialog ref={ref} aria-label={title} onCancel={event => { event.preventDefault(); if (!busy) onClose(); }} style={{ position: "fixed", inset: 0, margin: "auto", boxSizing: "border-box", width: "min(680px, 90vw)", maxHeight: "85vh", overflow: "auto", borderRadius: 16, padding: 24, border: "1px solid var(--ds-border-default)", background: "var(--ds-bg-dock)", color: "var(--ds-text-primary)" }}>
    <h2>{title}</h2>{children}<div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 16 }}>{footer}</div>
  </dialog>;
}
