import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import "./central-dialog.css";

/** Shared placement and backdrop; content owns its dialog semantics and busy state. */
export function CentralDialog({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  return createPortal(<div className="overlay central-dialog-overlay" onClick={event => {
    if (event.target === event.currentTarget) onClose();
  }}>{children}</div>, document.body);
}
