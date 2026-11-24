import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { QueuedPromptActionIcon, QueuedPromptList, QueuedPromptRow } from "@asterdesk/chat-ui/transcript";

type Item = {
  id: string;
  summary: string;
  title: string;
  bindDrag(handle: HTMLButtonElement, row: HTMLElement): void;
  onEdit(): void;
  onRemove(): void;
  onSendNow(): void;
};

type Props = { items: Item[]; busy: boolean };
const roots = new WeakMap<HTMLElement, Root>();

export function MobileQueuedPrompts({ items, busy }: Props) {
  if (!items.length) return null;
  return (
    <QueuedPromptList aria-label="排队消息">
      {items.map(item => (
        <QueuedPromptRow
          key={item.id}
          data-turn-id={item.id}
          summary={item.summary}
          summaryTitle={item.title}
          dragHandle={(
            <button
              type="button"
              className="composer-queued-prompt-action composer-queued-prompt-drag"
              disabled={busy || items.length < 2}
              title="拖动排序（或用上下方向键）"
              aria-label="拖动排序"
              aria-keyshortcuts="ArrowUp ArrowDown"
              ref={handle => { if (handle?.parentElement) item.bindDrag(handle, handle.parentElement); }}
            >
              <span aria-hidden="true">⠿</span>
            </button>
          )}
          actions={<>
            <button type="button" className="composer-queued-prompt-action" disabled={busy} title="立即发送" aria-label="立即发送" onClick={item.onSendNow}>
              <QueuedPromptActionIcon action="send-now" />
            </button>
            <button type="button" className="composer-queued-prompt-action composer-queued-prompt-remove"
              title="取消排队消息" aria-label="取消排队消息" disabled={busy} onClick={item.onRemove}>
              <QueuedPromptActionIcon action="remove" />
            </button>
            <button type="button" className="composer-queued-prompt-action composer-queued-prompt-edit"
              title="编辑队列消息" aria-label="编辑队列消息" disabled={busy} onClick={item.onEdit}>
              <QueuedPromptActionIcon action="edit" />
            </button>
          </>}
        />
      ))}
    </QueuedPromptList>
  );
}

export function renderQueuedPrompts(element: HTMLElement, props: Props) {
  let root = roots.get(element);
  if (!root) {
    if (props.items.length === 0) return;
    root = createRoot(element);
    roots.set(element, root);
  }
  flushSync(() => root.render(<MobileQueuedPrompts {...props} />));
}
