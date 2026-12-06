import i18n from "i18next";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { useComposerDraft } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerDraft";
import { useComposerSubmit } from "../../apps/desktop/src/features/chat/composer/hooks/useComposerSubmit";
import { readEditorValue } from "../../apps/desktop/src/features/chat/composer/editor";

/** Keep the real draft/submit/command/store path; the probe stubs only host APIs. */
export function ManualCompactionComposer({ onSubmit }: { onSubmit: (operation: Promise<void>) => void }) {
  const sessionId = useAppStore(state => state.activeSessionId);
  const draft = useComposerDraft({
    variant: "docked", activeSessionId: sessionId, workspacePath: "", sessions: [],
    composerPrefill: null, clearComposerPrefill: () => {}, t: i18n.t,
    invalidatePromptEnhancement: () => {}, inputBlocked: false,
  });
  const state = useAppStore.getState();
  const submit = useComposerSubmit({
    value: draft.value, draftKey: draft.draftKey, activeSessionId: sessionId,
    thinkingLevel: "off", modelReady: true, sendBlocked: false, pasting: false,
    waitForPasting: () => null, activeFileReferences: draft.activeFileReferences,
    t: i18n.t, draft, sendPrompt: state.sendPrompt, steerPrompt: state.steerPrompt,
    showToast: state.showToast,
  });
  return <div>
    <div ref={draft.ref} contentEditable role="textbox" aria-label="Probe draft"
      onInput={event => {
        const text = readEditorValue(event.currentTarget);
        draft.handleInput(text, text.length);
      }} />
    <button type="button" data-manual-compact-submit onClick={() => onSubmit(submit.submit())}>Submit draft</button>
  </div>;
}
