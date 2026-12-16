/** Framework-free chat views. React and the mobile DOM adapter render the same tree.
 * Keep chatView self-contained: remote-web embeds its compiled function in the page.
 * These descriptors contain trusted UI labels, never raw HTML or executable tool output.
 */
export type ChatView = {
  tag: "span" | "button";
  className: string;
  text?: string;
  attributes?: Record<string, string>;
  children?: ChatView[];
};
export type ChatViewInput =
  | { kind: "choice"; label: string; selected: boolean; multiple?: boolean }
  | { kind: "action"; label: string; primary?: boolean }
  | { kind: "activity"; label: string; running?: boolean }
  | { kind: "summary"; elapsed?: string; steps?: string };
export function chatView(input: ChatViewInput): ChatView {
  if (input.kind === "activity") return { tag: "span", className: `tool-activity-label chat-tool-label${input.running ? " running" : ""}`, text: input.label };
  if (input.kind === "choice") return {
    tag: "span", className: `chat-choice-content${input.selected ? " is-selected" : ""}`,
    children: [
      { tag: "span", className: `asktool-option-mark chat-choice-indicator${input.multiple ? " is-multiple" : ""}`, attributes: { "aria-hidden": "true" }, children: [{ tag: "span", className: "asktool-radio-dot chat-choice-dot" }] },
      { tag: "span", className: "asktool-option-text chat-choice-label", text: input.label },
    ],
  };
  if (input.kind === "action") return {
    tag: "button", className: `chat-action ${input.primary ? "chat-action-primary" : "chat-action-secondary"}`, text: input.label,
    attributes: { type: "button" },
  };
  return {
    tag: "span", className: "chat-process-summary",
    children: [
      ...(input.elapsed ? [{ tag: "span" as const, className: "chat-process-elapsed", text: input.elapsed }] : []),
      ...(input.elapsed && input.steps ? [{ tag: "span" as const, className: "transcript-meta-separator chat-process-separator", text: "·", attributes: { "aria-hidden": "true" } }] : []),
      ...(input.steps ? [{ tag: "span" as const, className: "chat-process-steps", text: input.steps }] : []),
    ],
  };
}

/** Shared semantic styles; hosts provide theme tokens, not a second copy of geometry. */
export const sharedChatCss = `
.chat-ui{--chat-ui-text:var(--ds-text-primary,var(--text,#171717));--chat-ui-muted:var(--ds-text-muted,var(--muted,#64748b));--chat-ui-option:var(--ds-bg-sidebar,var(--surface-hover,#e2e8ef));--chat-ui-card:var(--ds-tile,var(--surface,#fff));--chat-ui-primary:var(--appearance-user-bg,#182433);--chat-ui-on-primary:var(--appearance-user-fg,#fff);color:var(--chat-ui-text);font-size:var(--font-size-base,14px);line-height:1.65}
.chat-choice-content{display:flex;align-items:center;gap:10px;width:100%;min-width:0;text-align:left;color:inherit;font-size:inherit;line-height:inherit}
.chat-choice-content .chat-choice-indicator{display:inline-flex;align-items:center;justify-content:center;flex:0 0 16px;width:16px;height:16px;border:1.5px solid var(--chat-ui-muted,#64748b);border-radius:50%;background:transparent;box-sizing:border-box}
.chat-choice-content .chat-choice-indicator::after{display:none}
.chat-choice-content .chat-choice-dot{width:8px;height:8px;border-radius:50%;background:transparent}
.chat-choice-content.is-selected .chat-choice-indicator{border-color:var(--ds-accent,var(--chat-ui-primary,#182433));background:var(--ds-accent,var(--chat-ui-primary,#182433))}
.chat-choice-content.is-selected .chat-choice-dot{width:4px;height:7px;border:solid var(--chat-ui-on-primary,#fff);border-width:0 1.6px 1.6px 0;border-radius:0;background:transparent;transform:rotate(45deg) translate(-1px,-1px)}
.chat-choice-label{flex:1;min-width:0;overflow-wrap:anywhere}
.chat-ui .chat-action{display:inline-flex;align-items:center;justify-content:center;min-height:34px;padding:7px 13px;border:0;border-radius:10px;font:inherit;font-size:13px;font-weight:600;line-height:1.4;cursor:pointer;box-shadow:none;transition:filter .12s}
.chat-ui .chat-action-primary{background:var(--chat-ui-primary);color:var(--chat-ui-on-primary)}
.chat-ui .chat-action-secondary{background:transparent;color:var(--chat-ui-muted)}
.chat-ui .chat-action:hover:not(:disabled){filter:brightness(1.12)}
.chat-ui .chat-action:disabled{opacity:.5;cursor:default}
.chat-ui .chat-action:focus-visible{outline:2px solid var(--chat-ui-muted);outline-offset:2px}
.chat-process-summary{display:inline-flex;align-items:baseline;flex-wrap:wrap;gap:6px;color:var(--ds-text-muted,var(--muted,#64748b));font-size:var(--font-size-sm,13px);font-weight:400;line-height:1.6;font-variant-numeric:tabular-nums}
/* The desktop owns typography and middot spacing. Do not stack mobile flex
   gaps on top of its existing transcript-meta-separator margins. */
.turn-process-label > .chat-process-summary{display:inline;font:inherit;color:inherit;font-variant-numeric:inherit;gap:0}
.turn-process-label .chat-process-separator{opacity:1}
.chat-process-separator{opacity:.8}
.chat-tool-label{font-size:var(--text-sm,13px);font-weight:400;line-height:1.6;overflow-wrap:anywhere}
.chat-ui .chat-action.chat-action-primary{background:var(--chat-ui-primary);color:var(--chat-ui-on-primary)}
.chat-ui.chat-confirm-card{padding:14px 16px;border-radius:16px;background:var(--chat-ui-card);border:1px solid var(--border-subtle,var(--line,#e5e7eb));box-shadow:0 6px 24px rgb(0 0 0 / .04)}
.chat-ui .chat-card-heading{margin:0 0 10px;font-size:12px;font-weight:500;color:var(--chat-ui-muted)}
.chat-ui .chat-choice-button{display:flex;align-items:center;width:100%;min-height:36px;padding:8px 12px;border:0;border-radius:12px;background:var(--chat-ui-option);color:var(--chat-ui-text);font:inherit;text-align:left;cursor:pointer}
.chat-ui .chat-choice-button:focus-visible{outline:2px solid var(--chat-ui-muted);outline-offset:2px}
@media(prefers-reduced-motion:reduce){.chat-ui .chat-action{transition:none}}
`;
