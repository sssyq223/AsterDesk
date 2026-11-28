import type { ComponentPropsWithRef, ReactNode } from "react";
import { ArrowUp, Pencil, Trash2 } from "lucide-react";

type ListProps = ComponentPropsWithRef<"div"> & { reordering?: boolean };

export function QueuedPromptList({ reordering, className, ...props }: ListProps) {
  return <div {...props} className={[
    "composer-queued-prompts", reordering && "is-reordering", className,
  ].filter(Boolean).join(" ")} role="list" />;
}

type RowProps = ComponentPropsWithRef<"div"> & {
  dragHandle: ReactNode;
  summary: ReactNode;
  summaryTitle: string;
  actions: ReactNode;
  "data-drop-position"?: "before" | "after";
  "data-priority"?: "true" | "false";
  "data-turn-id"?: string;
};

export function QueuedPromptRow({ dragHandle, summary, summaryTitle, actions, className, ...props }: RowProps) {
  return (
    <div {...props} className={`composer-queued-prompt${className ? ` ${className}` : ""}`} role="listitem" data-testid="queued-prompt">
      {dragHandle}
      <span className="composer-queued-prompt-text" title={summaryTitle}>{summary}</span>
      {actions}
    </div>
  );
}

const actionIcons = { "send-now": ArrowUp, remove: Trash2, edit: Pencil };

export function QueuedPromptActionIcon({ action }: { action: keyof typeof actionIcons }) {
  const Icon = actionIcons[action];
  return <Icon size={14} strokeWidth={1.75} aria-hidden />;
}
