import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { SessionSummary } from "@asterdesk/shared";
import { api } from "../../../../lib/api";
import { normalizeProjectPath } from "../../../../lib/sidebar-session-groups";
import { useAppStore } from "../../../../stores/app-store";
import { allowsReferences, composerSuggestion, type ComposerDraftHandle } from "../plugins/suggestion-bridge";
import type { ComposerDraftController } from "./useComposerDraft";

export type SuggestionSource = {
  draft: Pick<ComposerDraftController,
    "ref" | "draftKey" | "referenceSessionId" | "editRevision" | "valueRef" | "readLiveDraft" | "fileReferencesRef" |
    "applyEditorDraft" | "composing" | "activeFileReferences" | "value"
  >;
  session?: SessionSummary;
  invalidatePromptEnhancement(): void;
};

/** What `ComposerInput` draws and does while a suggestion is on screen. */
export type ComposerSuggestionView = {
  readonly text: string;
  readonly index: number;
  readonly count: number;
  readonly retained: boolean;
  cycle(delta: -1 | 1): boolean;
  /** Screen-reader-only keyboard guidance, in the shell's language. */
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

function reportSession(input: { sessionId: string; modelKey?: string } | null, handle?: ComposerDraftHandle) {
  const restore = handle && composerSuggestion.hasSaved(handle);
  void api.pluginComposerActiveSession(input && restore ? { ...input, restorePrediction: true } : input).then(reply => {
    if (handle && restore && reply?.restorePrediction) composerSuggestion.restore(handle);
  }).catch(() => {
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
  pasting: boolean,
): ComposerSuggestionView | null {
  const { t } = useTranslation();
  const visible = useAppStore(visibleChat);
  // The plugin catalog may finish starting after the first composer mount.
  const ready = useAppStore(state => state.plugins?.some(plugin =>
    plugin.id === "pi.tab-prediction" && plugin.enabled && plugin.status === "ready"));
  const session = source?.session;
  const activeProjectPath = useAppStore(s => s.activeProjectPath);
  const projectPath = normalizeProjectPath(session?.projectPath ?? activeProjectPath) ?? undefined;
  const draft = source?.draft;
  const sessionId = session && session.id === visible && draft?.referenceSessionId === visible &&
    (session.source ?? "desktop") === "desktop" && session.capabilities?.canPrompt !== false &&
    !session.sideAskParent && !blocked ? visible : null;
  const modelKey = session?.providerId && session.modelId
    ? session.providerId + "/" + session.modelId
    : undefined;
  const latest = useRef(source);
  const pasteInProgress = useRef(pasting);
  const registered = useRef<ComposerDraftHandle | null>(null);
  useLayoutEffect(() => {
    latest.current = source;
    pasteInProgress.current = pasting;
  });

  // Register after the parent layout effect has painted the incoming owner.
  // Otherwise its retained group would be checked against the departing DOM.
  useEffect(() => {
    if (!sessionId) return;
    const editor = latest.current?.draft.ref.current;
    if (!editor) return;
    const visibleEditor = () => !document.hidden && editor.isConnected &&
      !editor.closest('[hidden], [inert], [aria-hidden="true"]') &&
      editor.checkVisibility({ visibilityProperty: true });
    const handle: ComposerDraftHandle = {
      sessionId,
      modelKey,
      read() {
        const current = latest.current?.draft;
        if (!current || current.referenceSessionId !== sessionId ||
          visibleChat(useAppStore.getState()) !== sessionId || !visibleEditor()) return null;
        return {
          sessionId,
          draftKey: current.draftKey,
          projectPath,
          revision: current.editRevision.current,
          composing: current.composing,
          pasting: pasteInProgress.current,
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
      reportSession({ sessionId, ...(modelKey ? { modelKey } : {}) }, handle);
    };
    sync();
    const interrupt = () => composerSuggestion.interrupt(handle);
    editor.addEventListener("compositionstart", interrupt);
    editor.addEventListener("paste", interrupt);
    document.addEventListener("visibilitychange", sync);
    return () => {
      editor.removeEventListener("compositionstart", interrupt);
      editor.removeEventListener("paste", interrupt);
      document.removeEventListener("visibilitychange", sync);
      release();
    };
  }, [sessionId, projectPath, modelKey, ready]);

  // The parent restores the incoming editor in its layout effect. A child
  // layout effect would publish the departing draft under the new session.
  useEffect(() => {
    if (registered.current) composerSuggestion.publish(registered.current);
  }, [draft?.value, draft?.activeFileReferences, draft?.composing, pasting]);

  const suggestion = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  if (!sessionId || !draft || draft.composing || draft.value || suggestion?.sessionId !== sessionId ||
      !allowsReferences(suggestion.expiresAt, draft.activeFileReferences, pasting)) return null;
  const index = suggestion.group?.index ?? 0;
  const count = suggestion.group?.candidates.length ?? 1;
  const hint = t("chat.suggestionHint");
  return {
    text: suggestion.text,
    retained: !!suggestion.requestId,
    index,
    count,
    hint: count > 1 ? `${t("askTool.candidatePosition", { current: index + 1, total: count })} ${hint}` : hint,
    cycle: delta => composerSuggestion.get() === suggestion && composerSuggestion.cycle(delta),
    accept: () => composerSuggestion.get() === suggestion && composerSuggestion.accept(),
    dismiss: () => {
      if (composerSuggestion.get() === suggestion) composerSuggestion.dismiss();
    },
  };
}
