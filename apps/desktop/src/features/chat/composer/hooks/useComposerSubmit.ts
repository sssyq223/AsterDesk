import { loadReferencedImage } from "../../../../lib/referenced-image-cache";
import { isImageReference } from "../image-attachments";
import { useRef, useState } from "react";
import type { TFunction } from "i18next";
import {
  canonicalThinkingLevel,
  restoreInlineComposerFileReferenceTokens,
  serializeComposerFileReferences,
  serializeInlineComposerFileReferences,
  stripInlineComposerFileReferenceTokens,
} from "@asterdesk/shared";
import type { AppState } from "../../../../stores/app-store";
import { useAppStore } from "../../../../stores/app-store";
import type { ComposerDraftSnapshot } from "../../../../lib/composer-smart-stop";
import { api } from "../../../../lib/api";
import {
  clearAssistantReplyQuote,
  formatAssistantReplyQuotePrompt,
  getAssistantReplyQuote,
  setAssistantReplyQuote,
} from "../../../../lib/assistant-reply-quote";
import { draftKeyForSession, readComposerDraft } from "../../../../lib/composer-draft-cache";
import { runExtensionCommand, runPaletteCommand } from "../../../../lib/commands";
import { resolveComposerCommand } from "../../../../hooks/use-composer-autocomplete";
import { readEditorValue, setEditorCaret, type ComposerFileReference } from "../editor";
import type { ComposerDraftController } from "./useComposerDraft";

type UseComposerSubmitOptions = {
  value: string;
  draftKey: string;
  activeSessionId: string | null | undefined;
  providerId?: string;
  modelId?: string;
  thinkingLevel: Parameters<AppState["configureActiveSession"]>[0]["thinkingLevel"];
  modelReady: boolean;
  sendBlocked: boolean;
  blockedReason?: string;
  isSteeringBlocked?: () => boolean;
  pasting: boolean;
  waitForPasting: () => Promise<void> | null;
  activeFileReferences: ComposerFileReference[];
  t: TFunction;
  sendPrompt: AppState["sendPrompt"];
  steerPrompt: AppState["steerPrompt"];
  showToast: AppState["showToast"];
  draft: Pick<
    ComposerDraftController,
    | "ref"
    | "draftSnapshot"
    | "clearDraftForKey"
    | "restoreDraftForKey"
    | "fileReferencesRef"
    | "setValue"
    | "setCursor"
  >;
};

export type ComposerSubmitController = {
  enhancingPrompt: boolean;
  enhancementUndoText: string | null;
  enhancementError: { message: string; code: string } | null;
  clearEnhancementError: () => void;
  invalidatePromptEnhancement: () => void;
  enhancePrompt: () => Promise<void>;
  undoPromptEnhancement: () => void;
  submit: (mode?: boolean | "immediate" | "yield") => Promise<void>;
};

/**
 * Own prompt enhancement and send orchestration. It deliberately receives the
 * draft controller as a narrow dependency so command dispatch and optimistic
 * draft clearing remain independent from editor rendering.
 */
export function useComposerSubmit({
  value,
  draftKey,
  activeSessionId,
  providerId,
  modelId,
  thinkingLevel,
  modelReady,
  sendBlocked,
  blockedReason,
  isSteeringBlocked,
  pasting,
  waitForPasting,
  activeFileReferences,
  t,
  sendPrompt,
  steerPrompt,
  showToast,
  draft,
}: UseComposerSubmitOptions): ComposerSubmitController {
  const [enhancingPrompt, setEnhancingPrompt] = useState(false);
  const [enhancementUndoText, setEnhancementUndoText] = useState<string | null>(null);
  const [enhancementError, setEnhancementError] = useState<{
    message: string;
    code: string;
  } | null>(null);
  const enhancementVersionRef = useRef(0);
  const enhancementRequestRef = useRef<symbol | null>(null);
  const submittingRef = useRef(new Set<string>());

  const invalidatePromptEnhancement = () => {
    enhancementVersionRef.current += 1;
    setEnhancementUndoText(null);
    setEnhancementError(null);
  };

  const enhancePrompt = async () => {
    const sourceText = value;
    const textToEnhance = stripInlineComposerFileReferenceTokens(
      sourceText,
      activeFileReferences,
    );
    const sourceKey = draftKey;
    const sourceVersion = enhancementVersionRef.current;
    if (
      !textToEnhance.trim() ||
      textToEnhance.trim().startsWith("/") ||
      !modelReady ||
      sendBlocked ||
      enhancingPrompt
    ) {
      return;
    }

    const requestToken = Symbol("prompt-enhancement");
    enhancementRequestRef.current = requestToken;
    setEnhancingPrompt(true);
    setEnhancementUndoText(null);
    setEnhancementError(null);
    try {
      const result = await api.enhancePrompt({
        sessionId: activeSessionId,
        draft: textToEnhance,
        providerId,
        modelId,
        thinkingLevel: canonicalThinkingLevel(thinkingLevel),
      });
      const currentKey = draftKeyForSession(useAppStore.getState().activeSessionId);
      if (
        enhancementRequestRef.current !== requestToken ||
        currentKey !== sourceKey ||
        enhancementVersionRef.current !== sourceVersion
      ) {
        return;
      }
      const modelDraft = result.enhancedDraft.trim();
      if (
        !modelDraft ||
        !stripInlineComposerFileReferenceTokens(modelDraft, activeFileReferences).trim()
      ) {
        throw Object.assign(new Error("The model returned an empty enhanced draft."), {
          code: "PROMPT_ENHANCEMENT_EMPTY",
        });
      }
      const enhancedDraft = restoreInlineComposerFileReferenceTokens(
        sourceText,
        modelDraft,
        activeFileReferences,
      );
      enhancementVersionRef.current += 1;
      draft.setValue(enhancedDraft);
      draft.setCursor(enhancedDraft.length);
      setEnhancementUndoText(sourceText);
      requestAnimationFrame(() => {
        const element = draft.ref.current;
        if (!element) return;
        element.focus();
        setEditorCaret(element, enhancedDraft.length);
      });
    } catch (error) {
      const currentKey = draftKeyForSession(useAppStore.getState().activeSessionId);
      if (
        enhancementRequestRef.current !== requestToken ||
        currentKey !== sourceKey ||
        enhancementVersionRef.current !== sourceVersion
      ) {
        return;
      }
      const typed = error as Error & { code?: string };
      setEnhancementError({
        message:
          typed.code === "TIMEOUT"
            ? t("chat.enhancementTimeout")
            : typed.message || t("chat.enhancementFailed"),
        code: typed.code || "PROMPT_ENHANCEMENT_FAILED",
      });
    } finally {
      if (enhancementRequestRef.current === requestToken) setEnhancingPrompt(false);
    }
  };

  const undoPromptEnhancement = () => {
    if (enhancementUndoText === null) return;
    invalidatePromptEnhancement();
    draft.setValue(enhancementUndoText);
    draft.setCursor(enhancementUndoText.length);
    requestAnimationFrame(() => {
      const element = draft.ref.current;
      if (!element) return;
      element.focus();
      setEditorCaret(element, enhancementUndoText.length);
    });
  };

  const submit = async (mode: boolean | "immediate" | "yield" = false) => {
    const state = useAppStore.getState();
    const currentSessionId = state.activeSessionId;
    if (draftKeyForSession(currentSessionId) !== draftKey) return;
    const currentText = draft.ref.current ? readEditorValue(draft.ref.current) : value;
    // Connection/admission latency belongs to one session and one input lane.
    // A pending initial send must not lock another session or its follow-ups;
    // each lane still coalesces duplicate clicks until that admission settles.
    const followUp = Boolean(currentSessionId && state.runningSessions[currentSessionId]) &&
      !currentText.trimStart().startsWith("/");
    const lane = followUp ? (mode === false ? "queue" : "steer") : "send";
    const submissionKey = JSON.stringify([currentSessionId ?? null, lane]);
    if (submittingRef.current.has(submissionKey)) return;
    submittingRef.current.add(submissionKey);
    let ownsSubmission = true;
    try {
    const yieldWait = mode === "yield";
    const steering = mode === true || yieldWait;
    const immediate = mode === "immediate";
    // The paste signal is synchronous; React's `pasting` value can still be
    // false when paste and submit happen in the same event turn.
    const pendingPaste = waitForPasting();
    if (pendingPaste) await pendingPaste;
    if (useAppStore.getState().activeSessionId !== currentSessionId) return;
    const text = currentText;
    if (draft.ref.current && readEditorValue(draft.ref.current) !== text) return;
    const submittedDraft = draft.draftSnapshot(text);
    const submitReferences = submittedDraft.fileReferences;
    // Failed or restored optimistic references remain editable/removable, but
    // cannot become a prompt or a durable queue entry.
    if (submitReferences.some((reference) => /^pending:\/\//i.test(reference.path))) {
      showToast(t("chat.pasteInProgress"), { variant: "error" });
      return;
    }
    const inlineContent = serializeInlineComposerFileReferences(text, submitReferences);
    const serializedContent = serializeComposerFileReferences(text, submitReferences);
    if (!serializedContent) return;
    if (sendBlocked) {
      if (blockedReason) {
        showToast(blockedReason, { variant: "info" });
      } else if (pasting) {
        showToast(t("chat.pasteInProgress"), { variant: "info" });
      } else {
        showToast(t("chat.nativeSessionBusy"), { variant: "info" });
      }
      return;
    }
    // The optimistic user row must have bytes, dimensions and its durable
    // content-hash alias ready before it replaces the composer preview.
    const images = submitReferences.filter((reference) => isImageReference(reference) &&
      (!reference.token || text.includes(reference.token)));
    if (images.length) {
      const imageOwner = useAppStore.getState().activeSessionId;
      const imageRoot = useAppStore.getState().workspace?.path ?? null;
      // Recheck after paste persistence: the turn may have ended while saving.
      // Existing queue entries also keep ordinary sends in the queue handoff
      // even before the next running-status event. Neither path inserts an
      // optimistic transcript image. Warm only captured cache keys; late
      // display IO must not mutate any session's draft.
      const queueState = useAppStore.getState();
      const queueOnly = mode === false && currentSessionId &&
        (queueState.runningSessions[currentSessionId] ||
          (queueState.queuedPrompts?.[currentSessionId]?.length ?? 0) > 0) &&
        !text.trimStart().startsWith("/");
      if (queueOnly) {
        void Promise.all(images.map(async (image) =>
          loadReferencedImage(imageRoot, image.path, image.mimeType))).catch(() => {});
      } else {
        const originalReferences = draft.fileReferencesRef.current;
        await Promise.all(images.map((image) => loadReferencedImage(imageRoot, image.path, image.mimeType)));
        if (useAppStore.getState().activeSessionId !== imageOwner) return;
        // Do not send an obsolete draft if the user edited while a cold image read ran.
        if (draft.ref.current && readEditorValue(draft.ref.current) !== text) return;
        if (draft.fileReferencesRef.current !== originalReferences) return;
      }
    }
    invalidatePromptEnhancement();
    const submittedDraftKey = draftKey;
    const submittedSessionId = useAppStore.getState().activeSessionId;
    // Slash dispatch stays local for builtin and extension commands, while
    // templates, skills, and unknown aliases continue as normal prompt text.
    if (!steering && serializedContent.startsWith("/")) {
      const commandEnd = serializedContent.search(/\s/);
      const name = serializedContent.slice(
        1,
        commandEnd === -1 ? undefined : commandEnd,
      );
      const command = name ? await resolveComposerCommand(name) : null;
      // Resolving a cold command menu must not target a newly selected session
      // or discard typing that happened while its IPC request was pending.
      if (useAppStore.getState().activeSessionId !== submittedSessionId) return;
      if (draft.ref.current && readEditorValue(draft.ref.current) !== text) return;
      if (command && command.kind !== "template" && command.id) {
        const commandBody =
          commandEnd === -1 ? "" : serializedContent.slice(commandEnd).trim();
        const isModeCommand =
          command.id === "builtin.mode.agent" ||
          command.id === "builtin.mode.plan" ||
          command.id === "builtin.mode.goal";
        if (isModeCommand) {
          if (commandBody && !modelReady) {
            showToast(t("errors.MODEL_NOT_CONFIGURED"), { variant: "error" });
            return;
          }
          const visibleDraft = text.trim();
          const visibleCommandEnd = visibleDraft.search(/\s/);
          const visibleCommandBody = visibleCommandEnd === -1
            ? "" : visibleDraft.slice(visibleCommandEnd).trim();
          const bodyDraft: ComposerDraftSnapshot = {
            text: visibleCommandBody,
            fileReferences: submitReferences.filter((reference) =>
              !reference.token || visibleCommandBody.includes(reference.token)),
          };
          // Match ordinary sends: clear before asynchronous mode admission,
          // never after the provider response (which may take minutes).
          draft.clearDraftForKey(submittedDraftKey);
          try {
            await runPaletteCommand(command.id);
            if (commandBody) {
              // An existing session remains the owner even after navigation.
              // A home draft has no durable owner yet, so do not send it into
              // a different session selected during configure/IPC.
              if (!submittedSessionId && useAppStore.getState().activeSessionId) {
                draft.restoreDraftForKey(submittedDraftKey, submittedDraft);
                return;
              }
              const accepted = await sendPrompt(
                serializeInlineComposerFileReferences(visibleCommandBody, submitReferences),
                bodyDraft,
                submittedSessionId ?? undefined,
                // A mode change takes effect next turn, never as same-turn steering.
                immediate && !(submittedSessionId && useAppStore.getState().runningSessions[submittedSessionId]),
              );
              if (!accepted) draft.restoreDraftForKey(submittedDraftKey, submittedDraft);
            }
          } catch (error) {
            draft.restoreDraftForKey(submittedDraftKey, submittedDraft);
            showToast(error instanceof Error ? error.message : String(error), {
              variant: "error",
            });
          }
          return;
        }
        if (command.kind === "extension") {
          try {
            await runExtensionCommand(command.name, commandBody);
            draft.clearDraftForKey(submittedDraftKey);
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error), {
              variant: "error",
            });
          }
          return;
        }
        if (command.kind === "builtin" && command.id === "builtin.agent.compact" && !commandBody) {
          const state = useAppStore.getState();
          const busy = state.isRunning || (submittedSessionId &&
            (state.runningSessions[submittedSessionId] || state.manualCompactions[submittedSessionId] !== undefined));
          // Admission is synchronous; clear the accepted slash draft before
          // waiting for the foreground operation, preserving busy rejections.
          const operation = runPaletteCommand(command.id);
          if (submittedSessionId && !busy) draft.clearDraftForKey(submittedDraftKey);
          await operation;
          return;
        }
        if (!commandBody) {
          try {
            if (command.kind === "builtin") await runPaletteCommand(command.id);
            else await api.executeCommand(command.id);
            draft.clearDraftForKey(submittedDraftKey);
          } catch (error) {
            showToast(error instanceof Error ? error.message : String(error), {
              variant: "error",
            });
          }
          return;
        }
      }
    }
    if (!steering && lane !== "steer" && !modelReady) {
      showToast(t("errors.MODEL_NOT_CONFIGURED"), { variant: "error" });
      return;
    }
    // A confirmation can arrive during paste, image or command resolution.
    // Leave refused drafts intact without blocking ordinary next-turn queuing.
    if ((steering || immediate) && typeof isSteeringBlocked === "function" && isSteeringBlocked()) {
      showToast(t("chat.expertConfirmation.pending"), { variant: "info" });
      return;
    }
    // A prompt accepted by Ctrl+Enter is inserted optimistically before the
    // provider round trip completes. Clear the submitted draft at the same
    // boundary for every send mode so the composer cannot show the same
    // message after it already appeared in the transcript. The restore path
    // below protects the draft when admission fails.
    const activeQuote = submittedSessionId ? getAssistantReplyQuote(submittedSessionId) : undefined;
    const outgoingContent = activeQuote
      ? formatAssistantReplyQuotePrompt(activeQuote, inlineContent)
      : inlineContent;
    if (activeQuote) clearAssistantReplyQuote(submittedSessionId);
    draft.clearDraftForKey(submittedDraftKey);
    if (lane === "steer") {
      // Clearing the DOM transfers this draft. A repeat key now sees an empty
      // editor, while newly typed input can steer the same running command.
      submittingRef.current.delete(submissionKey);
      ownsSubmission = false;
    }
    const accepted = steering
      ? await steerPrompt(outgoingContent, submittedDraft, yieldWait)
      : await sendPrompt(outgoingContent, submittedDraft, undefined, immediate);
    if (lane !== "steer" && (immediate || steering)) {
      // Do not erase newer typing while admission/attachment IO was pending.
      const currentText = draft.ref.current ? readEditorValue(draft.ref.current) : value;
      const currentKey = draftKeyForSession(useAppStore.getState().activeSessionId);
      // Home submission materializes a session; navigation to another existing
      // session instead clears only the unchanged source cache slot.
      const clearingKey = !activeSessionId && submittedDraftKey === draftKeyForSession(null)
        ? currentKey : submittedDraftKey;
      const cached = currentKey === clearingKey ? undefined : readComposerDraft(clearingKey);
      const unchanged = currentKey === clearingKey ? currentText === text
        : cached?.text === submittedDraft.text && JSON.stringify(cached.fileReferences) === JSON.stringify(submittedDraft.fileReferences);
      if (accepted && unchanged) {
        draft.clearDraftForKey(clearingKey);
        if (clearingKey !== submittedDraftKey) draft.clearDraftForKey(submittedDraftKey);
      }
    }
    if (!accepted) {
      draft.restoreDraftForKey(submittedDraftKey, submittedDraft);
      if (activeQuote) setAssistantReplyQuote(activeQuote);
    }
    } finally {
      if (ownsSubmission) submittingRef.current.delete(submissionKey);
    }
  };

  return {
    enhancingPrompt,
    enhancementUndoText,
    enhancementError,
    clearEnhancementError: () => setEnhancementError(null),
    invalidatePromptEnhancement,
    enhancePrompt,
    undoPromptEnhancement,
    submit,
  };
}
