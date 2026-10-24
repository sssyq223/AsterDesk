import { createElement, type ReactElement } from "react";
import { chatView, type ChatView, type ChatViewInput } from "@asterdesk/shared";
function renderView(view: ChatView, key?: number): ReactElement {
  return createElement(view.tag, { key, className: view.className, ...view.attributes },
    view.text, ...(view.children ?? []).map((child, index) => renderView(child, index)));
}
/** State, authorization and translation remain in each host. */
export function SharedChatView(props: ChatViewInput): ReactElement { return renderView(chatView(props)); }
