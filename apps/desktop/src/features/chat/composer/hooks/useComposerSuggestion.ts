import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@asterdesk/shared";
import { api } from "../../../../lib/api";
import { useAppStore } from "../../../../stores/app-store";
import { composerSuggestion, type ComposerDraftHandle } from "../plugins/suggestion-bridge";
import type { ComposerDraftController } from "./useComposerDraft";

export type SuggestionSource = {
  draft: Pick<ComposerDraftController,
    "ref" | "referenceSessionId" | "valueRef" | "readLiveDraft" | "fileReferencesRef" |
    "applyEditorDraft" | "composing" | "activeFileReferences" | "value"
  >;
  session?: SessionSummary;
  invalidatePromptEnhancement(): void;
};

/** What `ComposerInput` draws and does while a suggestion is on screen. */
export type ComposerSuggestionView = {
  readonly text: string;
  /** `Tab` / `Esc` hint drawn beside the line, in the shell's language. */
  readonly hint: string;
  /** Take it: the draft becomes the text and the caret lands at its end. */
  accept(): boolean;
  dismiss(): void;
};

const subscribe = (listener: () => void) => composerSuggestion.subscribe(listener);
const snapshot = () => composerSuggestion.get();
/**
 * There is no shell state to read while the app is rendered to a string, and
 * React requires this third snapshot for exactly that pass: a suggestion is a
 * live-window fact, so a server render starts with none.
 */
const serverSnapshot = (): null => null;

function reportSession(input: { sessionId: string; modelKey?: string } | null) {
  void api.pluginComposerActiveSession(input).catch(() => {
    console.warn("Could not update the visible plugin composer session");
  });
}

// During a cold switch the retained pane can still show the previous session.
function visibleChat(state: ReturnType<typeof useAppStore.getState>) {
  const visible = state.retainedSessionIds[0] ?? state.selectingSessionId ?? state.activeSessionId;
  return state.page === "chat" && visible === state.activeSessionId ? visible : null;
}

export function useComposerSuggestion(
  source: SuggestionSource | undefined,
  blocked: boolean,
): ComposerSuggestionView | null {
  const { t } = useTranslation();
  const visible = useAppStore(visibleChat);
  const session = source?.session;
  const draft = source?.draft;
  const sessionId = session && session.id === visible && draft?.referenceSessionId === visible &&
    (session.source ?? "desktop") === "desktop" && session.capabilities?.canPrompt !== false &&
    !session.sideAskParent && !blocked ? visible : null;
  const modelKey = session?.providerId && session.modelId
    ? session.providerId + "/" + session.modelId
    : undefined;
  const latest = useRef(source);
  const registered = useRef<ComposerDraftHandle | null>(null);
  useLayoutEffect(() => {
    latest.current = source;
  });

  useLayoutEffect(() => {
    if (!sessionId) return;
    const editor = latest.current?.draft.ref.current;
    if (!editor) return;
    const visibleEditor = () => !document.hidden && editor.isConnected &&
      !editor.closest('[hidden], [inert], [aria-hidden="true"]') &&
      editor.checkVisibility({ visibilityProperty: true });
    const handle: ComposerDraftHandle = {
      read() {
        const current = latest.current?.draft;
        if (!current || current.composing || current.referenceSessionId !== sessionId ||
          visibleChat(useAppStore.getState()) !== sessionId || !visibleEditor()) return null;
        return {
          sessionId,
          // Imperative paste can update the ref before the next DOM paint.
          text: current.valueRef.current || current.readLiveDraft(),
          references: current.fileReferencesRef.current.filter((ref) => ref.sessionId === sessionId),
        };
      },
      write(text, _references, caret, focus) {
        const current = latest.current;
        if (!current) return;
        current.invalidatePromptEnhancement();
        if (focus) editor.focus({ preventScroll: true });
        current.draft.applyEditorDraft(text, current.draft.fileReferencesRef.current, caret);
      },
    };
    let unregister: (() => void) | undefined;
    const release = () => {
      if (!unregister) return;
      unregister();
      unregister = undefined;
      registered.current = null;
      reportSession(null);
    };
    const sync = () => {
      if (!visibleEditor()) return release();
      if (unregister) return;
      registered.current = handle;
      unregister = composerSuggestion.register(handle);
      reportSession({ sessionId, ...(modelKey ? { modelKey } : {}) });
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      release();
    };
  }, [sessionId, modelKey]);

  useLayoutEffect(() => {
    if (registered.current) composerSuggestion.publish(registered.current);
  }, [draft?.value, draft?.activeFileReferences, draft?.composing]);

  const suggestion = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  if (!sessionId || !draft || draft.composing || draft.value || draft.activeFileReferences.length ||
      suggestion?.sessionId !== sessionId) return null;
  return {
    text: suggestion.text,
    hint: t("chat.suggestionHint"),
    accept: () => composerSuggestion.get() === suggestion && composerSuggestion.accept(),
    dismiss: () => {
      if (composerSuggestion.get() === suggestion) composerSuggestion.dismiss();
    },
  };
}
