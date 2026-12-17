import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Native top-layer dialogs own focus and never leak Escape into assistant settings. */
export function AudioConfigDialog({ open, busy, title, onClose, children, footer, library = false }: {
  open: boolean; busy: boolean; title: string; onClose: () => void;
  children: ReactNode; footer: ReactNode; library?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    const previous = document.activeElement;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
    return () => {
      if (dialog.open) dialog.close();
      if (open && previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, [open]);
  return createPortal(<dialog ref={ref} aria-labelledby={titleId}
    className={`audio-settings-dialog${library ? " audio-library-dialog" : ""}`}
    onKeyDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="audio-dialog-header"><h2 id={titleId}>{title}</h2></header>
    <div className="audio-dialog-body">{children}</div>
    <footer className="audio-dialog-footer">{footer}</footer>
  </dialog>, document.body);
}
