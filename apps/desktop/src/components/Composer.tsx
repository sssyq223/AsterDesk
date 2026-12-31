import { useContextUsageSnapshot } from "../hooks/useContextUsageSnapshot";
import { resolveContextWindow } from "../lib/context-usage";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  Mode,
  PermissionMode,
} from "@asterdesk/shared";
import {
  initialThinkingLevelForBinding,
  modelIdsMatch,
  normalizeLargePasteThreshold,
  stripInlineComposerFileReferenceTokens,
} from "@asterdesk/shared";
import { useAppStore } from "../stores/app-store";
import { composerContextStyle, latestTurnContextInspector } from "../lib/latest-turn-context";
import { activeTaskExecution } from "../lib/task-slot";
import { publishComposerDockHeight } from "../lib/composer-dock-height";
import { headAsk, queuedAskCount } from "../lib/pending-asks";
import { headPermission } from "../lib/pending-permissions";
import type { QueuedPrompt } from "../lib/queued-prompts";
import {
  modelDisplayName,
  thinkingLevelDisplayName,
} from "../lib/composer-models";
import {
  providerThinkingLevels,
  resolveComposerThinkingProvider,
} from "../lib/session-thinking";
import {
  useComposerAutocomplete,
} from "../hooks/use-composer-autocomplete";
import { ComposerAutocomplete } from "./ComposerAutocomplete";
import { AskToolCard } from "./AskToolCard";
import { PlanApprovalBar } from "./PlanApprovalBar";
import {
  COMPOSER_MAX_VISIBLE_ROWS,
  COMPOSER_MIN_HEIGHT_PX,
  PLACEHOLDER_KEYS,
  cssPixels,
  isPermissionMode,
  isThinkingLevel,
  thinkingLevelForProvider,
  thinkingProviderForModel,
  THINKING_LEVELS,
  type ComposerPrefill,
} from "../features/chat/composer/model";
import {
  createFileReference,
  editorSelectionRange,
  isImageFilePath,
  nextChipToken,
} from "../features/chat/composer/editor";
import { useComposerAttachments } from "../features/chat/composer/hooks/useComposerAttachments";
import { useComposerDraft } from "../features/chat/composer/hooks/useComposerDraft";
import { useComposerSubmit } from "../features/chat/composer/hooks/useComposerSubmit";
import { ComposerAttachmentRecovery, ComposerImageAttachments } from "../features/chat/composer/ComposerImageAttachments";
import { ComposerInput } from "../features/chat/composer/ComposerInput";
import { AssistantReplyQuoteBanner } from "../features/chat/composer/AssistantReplyQuoteBanner";
import { subscribeAssistantDropItems } from "../lib/assistant-drop-bridge";
import { clearAssistantReplyQuote, getAssistantReplyQuote } from "../lib/assistant-reply-quote";
import { useAssistantPresentation } from "../lib/assistant-presentation";
import { useComposerModelMenu } from "../features/chat/composer/hooks/useComposerModelMenu";
import { ComposerToolbar } from "../features/chat/composer/ComposerToolbar";
import { ComposerStatus } from "../features/chat/composer/ComposerStatus";
import { useSessionExpert } from "../features/experts/useSessionExpert";
import { NativeSessionNotice } from "../features/chat/composer/NativeSessionNotice";
import { ComposerChangesSummary } from "../features/chat/composer/ComposerChangesSummary";
import { ComposerProgressRow } from "../features/chat/task-progress/ComposerProgressRow";
import { PlanTaskStatusBar } from "./PlanTaskStatusBar";

const EMPTY_QUEUED_PROMPTS: QueuedPrompt[] = [];

export {
  THINKING_LEVELS,
  thinkingLevelForProvider,
  thinkingProviderForModel,
  type ComposerPrefill,
} from "../features/chat/composer/model";

export function Composer({
  variant = "docked",
  prefill,
  assistantPresentation,
}: {
  variant?: "home" | "docked";
  prefill?: ComposerPrefill | null;
  /** Resolved by the stable chat surface; presentation only, never authority. */
  assistantPresentation?: boolean;
}) {
  const { t } = useTranslation();
  const sendPrompt = useAppStore((s) => s.sendPrompt);
  const steerPrompt = useAppStore((s) => s.steerPrompt);
  const removeQueuedPrompt = useAppStore((s) => s.removeQueuedPrompt);
  const moveQueuedPrompt = useAppStore((s) => s.moveQueuedPrompt);
  const editQueuedPrompt = useAppStore((s) => s.editQueuedPrompt);
  const sendQueuedNow = useAppStore((s) => s.sendQueuedNow);
  const abort = useAppStore((s) => s.abort);
  const isRunning = useAppStore((s) => s.isRunning);
  const planningState = useAppStore((s) =>
    s.activeSessionId ? s.planningStates[s.activeSessionId] : undefined,
  );
  const settings = useAppStore((s) => s.settings);
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const localAssistant = useAssistantPresentation(assistantPresentation === undefined ? activeSessionId : undefined);
  const assistant = assistantPresentation ?? localAssistant;

  const activeSessionSummary = sessions.find((session) => session.id === activeSessionId);
  const activeRuntimeStatus = useAppStore((s) =>
    s.activeSessionId ? s.agentStatuses[s.activeSessionId] : undefined,
  );
  const nativeSession = activeSessionSummary?.source === "pi-native";
  const nativeReadOnly =
    nativeSession && activeSessionSummary.capabilities?.canPrompt !== true;
  const nativeInputBlocked = nativeReadOnly || (nativeSession && isRunning);
  const workspacePath = useAppStore((s) => s.workspace?.path ?? "");
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const liveMessages = useAppStore((s) => s.messages);
  const sessionCompactions = useAppStore((s) =>
    s.activeSessionId ? s.sessionCompactions[s.activeSessionId] : undefined,
  );
  const contextHistoryReady = useAppStore((s) =>
    !!s.activeSessionId && (s.selectingSessionId !== s.activeSessionId ||
      s.sessionHistory[s.activeSessionId]?.contentLimited === true),
  );
  const contextSessionRunning = useAppStore((s) => !!s.activeSessionId && !!s.runningSessions[s.activeSessionId]);
  const contextHistoryStart = useAppStore((s) => s.activeSessionId ? s.sessionHistory[s.activeSessionId]?.messageStart : undefined);
  const contextStatus = useContextUsageSnapshot(
    activeSessionSummary, liveMessages, sessionCompactions?.findLast(mark => !mark.phase),
    resolveContextWindow(activeSessionSummary?.providerId, activeSessionSummary?.modelId, providerModels, providers),
    activeRuntimeStatus, contextHistoryReady, contextSessionRunning, contextHistoryStart,
  );
  // One inspector in the composer toolbar, always the newest turn with usage.
  const composerContextUsage = useMemo(
    () =>
      latestTurnContextInspector(
        liveMessages,
        providerModels,
        providers,
        sessionCompactions,
        contextStatus,
      ),
    [liveMessages, providerModels, providers, sessionCompactions, contextStatus],
  );
  const configureActiveSession = useAppStore((s) => s.configureActiveSession);
  const compactContext = useAppStore((s) => s.compactContext);
  const queuePaused = useAppStore((s) =>
    s.activeSessionId ? s.queuePaused[s.activeSessionId] : undefined,
  );
  const showToast = useAppStore((s) => s.showToast);
  const composerPrefill = useAppStore((s) => s.composerPrefill);
  const clearComposerPrefill = useAppStore((s) => s.clearComposerPrefill);
  const planCheckpoint = useAppStore((s) =>
    s.activeSessionId ? s.planCheckpoints[s.activeSessionId] : undefined,
  );
  const pendingAsk = useAppStore((s) =>
    headAsk(s.pendingAsks, s.activeSessionId),
  );
  const pendingPermission = useAppStore((s) =>
    headPermission(s.pendingPermissions, s.activeSessionId),
  );
  const queuedAsks = useAppStore((s) =>
    queuedAskCount(s.pendingAsks, s.activeSessionId),
  );
  const queuedPrompts = useAppStore((s) =>
    s.activeSessionId
      ? s.queuedPrompts[s.activeSessionId] ?? EMPTY_QUEUED_PROMPTS
      : EMPTY_QUEUED_PROMPTS,
  );
  const [permissionOpen, setPermissionOpen] = useState(false);
  const enhancementInvalidateRef = useRef<() => void>(() => {});
  const transformInvalidateRef = useRef<(() => void) | null>(null);
  const composerShellRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);

  const invalidatePromptEnhancement = () => {
    enhancementInvalidateRef.current();
    transformInvalidateRef.current?.();
  };

  const draft = useComposerDraft({
    variant,
    activeSessionId,
    workspacePath,
    sessions,
    composerPrefill,
    clearComposerPrefill,
    prefill,
    t,
    invalidatePromptEnhancement,
    inputBlocked: planCheckpoint?.status === "pending" || nativeInputBlocked,
  });
  const {
    ref,
    draftKey,
    referenceSessionId,
    value,
    valueRef,
    cursor,
    composing,
    setComposing,
    inputFocused,
    setInputFocused,
    placeholderIndex,
    activeFileReferences,
    fileReferencesRef,
    applyEditorDraft,
    snapshotReferences,
    persistDraft,
    commitEditorDom,
    readLiveDraft,
    insertNewlineInEditor,
    handleInput,
  } = draft;

  const hasDraftContent = Boolean(value.trim() || activeFileReferences.length);
  const expert = useSessionExpert(activeSessionSummary, assistant, isRunning, hasDraftContent ? abort : undefined);
  const cardPending = expert.pending ||
    Boolean(pendingAsk) ||
    planCheckpoint?.status === "pending" ||
    Boolean(pendingPermission);
  const approvalPending = planCheckpoint?.status === "pending";
  const largePasteThreshold = normalizeLargePasteThreshold(
    settings?.largePasteThreshold,
  );
  const attachments = useComposerAttachments({
    inputBlocked: approvalPending || nativeSession,
    activeSessionId,
    draftKey,
    largePasteThreshold,
    t,
    draft: {
      ref,
      valueRef,
      fileReferencesRef: draft.fileReferencesRef,
      composingRef: draft.composingRef,
      applyEditorDraft,
      replaceFileReferences: draft.replaceFileReferences,
      snapshotReferences,
      commitEditorDom,
    },
  });
  const {
    pasting,
    pasteBlocksInput,
    waitForPasting,
    dropTargetActive,
    pickAndAttach,
    pasteClipboardFiles,
    handleDroppedItems,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    openDroppedFolderAsProject,
    insertDroppedDirectoryPaths,
    dismissDroppedDirectories,
    droppedDirectories,
  } = attachments;
  const executionActive = useAppStore((s) => activeTaskExecution(s, s.activeSessionId));
  const runActive = isRunning || executionActive;
  // Clipboard images paint immediately and persist in the background. Keep the
  // editor writable during that IO; only sending and attachment mutations wait.
  const inputBlocked = approvalPending || pasteBlocksInput || nativeInputBlocked;
  // The draft hook has restored this session's text before this layout effect.
  // A late history response must never take focus from another control.
  useLayoutEffect(() => {
    const editor = ref.current;
    const focused = document.activeElement;
    if (!editor?.isContentEditable || !activeSessionId || document.querySelector('[aria-modal="true"], dialog[open]')) return;
    const row = focused?.closest<HTMLElement>("[data-sidebar-session-row]");
    if (focused === document.body || row?.dataset.sidebarSessionRow === activeSessionId) {
      editor.focus({ preventScroll: true });
    }
  }, [activeSessionId, ref]);

  const handleDroppedItemsRef = useRef(handleDroppedItems);
  handleDroppedItemsRef.current = handleDroppedItems;
  useEffect(() => {
    if (!assistant || !activeSessionId) return;
    return subscribeAssistantDropItems((payload) => {
      if (payload.sessionId !== activeSessionId) return;
      handleDroppedItemsRef.current(payload.files, payload.directories);
      ref.current?.focus({ preventScroll: true });
    });
  }, [assistant, activeSessionId, ref]);

  const controlsBlocked = approvalPending || nativeSession;
  const attachmentControlsBlocked = inputBlocked || pasting;
  const sendBlocked = approvalPending || nativeInputBlocked || !!expert.blockedReason;
  const enhancementDraft = stripInlineComposerFileReferenceTokens(
    value,
    activeFileReferences,
  );
  // Edit returns one queued row to the composer. The row is removed and its
  // captured draft becomes the input, so the input must be empty first: the
  // live read is the only current source (the draft cache is not per keystroke).
  const handleEditQueuedPrompt = (id: string) => {
    if (readLiveDraft().trim() || activeFileReferences.length) {
      showToast(t("chat.editQueuedPromptBusy"), { variant: "info" });
      return;
    }
    editQueuedPrompt(id);
  };
  const placeholderKeys = PLACEHOLDER_KEYS[variant];
  const placeholderKey =
    placeholderKeys[placeholderIndex % placeholderKeys.length] ?? placeholderKeys[0];
  const placeholderText = t(placeholderKey);

  const textareaMetricsRef = useRef<{ lineHeight: number; verticalChrome: number } | null>(null);
  const appliedHeightRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    textareaMetricsRef.current = null;
    appliedHeightRef.current = null;
  }, [variant, assistant]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    let metrics = textareaMetricsRef.current;
    if (!metrics) {
      const style = window.getComputedStyle(el);
      metrics = {
        lineHeight: cssPixels(style.lineHeight) || COMPOSER_MIN_HEIGHT_PX,
        verticalChrome:
          cssPixels(style.paddingTop) +
          cssPixels(style.paddingBottom) +
          cssPixels(style.borderTopWidth) +
          cssPixels(style.borderBottomWidth),
      };
      textareaMetricsRef.current = metrics;
    }
    const maxHeight = Math.ceil(
      metrics.lineHeight * COMPOSER_MAX_VISIBLE_ROWS + metrics.verticalChrome,
    );
    const applied =
      appliedHeightRef.current !== null &&
      el.style.height === `${appliedHeightRef.current}px`
        ? appliedHeightRef.current
        : null;
    let content = applied === null ? -1 : el.scrollHeight;
    if (
      applied === null ||
      (content <= el.clientHeight && applied > COMPOSER_MIN_HEIGHT_PX)
    ) {
      el.style.height = "auto";
      content = el.scrollHeight;
    }
    const minHeight = assistant ? Math.ceil(metrics.lineHeight + metrics.verticalChrome) : COMPOSER_MIN_HEIGHT_PX;
    const next = Math.max(minHeight, Math.min(content, maxHeight));
    if (appliedHeightRef.current !== next || el.style.height !== `${next}px`) {
      el.style.height = `${next}px`;
      appliedHeightRef.current = next;
    }
    // CSS owns overflow against the actual client box, including wrapping and
    // font changes that do not change the draft and therefore do not run here.
    //
    // This is the editor's final height for the session being shown, and the
    // dock publisher below runs after it in the same commit. `activeSessionId`
    // is a dependency for that reason alone: the draft hook restores the
    // destination session's text earlier in this commit, and the publisher must
    // never measure a dock whose editor still carries the departing session's
    // height.
  }, [value, variant, assistant, activeSessionId]);

  const activeSession = activeSessionSummary;
  const draftConfiguration = useAppStore((s) => s.draftConfiguration);
  const mode: Mode = activeSession
    ? activeSession.mode
    : (draftConfiguration?.mode ?? settings?.defaultMode ?? "agent");
  const planningLive =
    isRunning &&
    planningState === "planning" &&
    (mode === "plan" || mode === "goal");
  // Permission mode (D115/D132): inherited sessions still resolve through the
  // global setting, but the composer presents only the effective mode.
  const globalPermissionMode: PermissionMode =
    settings?.defaultPermissionMode ?? "ask";
  const sessionPermissionMode: PermissionMode = activeSession
    ? isPermissionMode(activeSession.permissionMode)
      ? activeSession.permissionMode
      : "inherit"
    : isPermissionMode(draftConfiguration?.permissionMode)
      ? draftConfiguration.permissionMode
      : "inherit";
  const effectivePermissionMode: Exclude<PermissionMode, "inherit"> =
    sessionPermissionMode === "inherit"
      ? (globalPermissionMode as Exclude<PermissionMode, "inherit">)
      : sessionPermissionMode;
  const composerPermissionMode: Exclude<PermissionMode, "inherit"> =
    effectivePermissionMode;
  const provider = providers.find(
    (candidate) =>
      candidate.id ===
      (activeSession?.providerId ??
        (!activeSession ? draftConfiguration?.providerId : undefined) ??
        settings?.defaultProviderId),
  );
  const modelId =
    activeSession?.modelId ??
    (!activeSession ? draftConfiguration?.modelId : undefined) ??
    settings?.defaultModelId ??
    provider?.defaultModelId;
  const selectedModelCatalog = provider ? providerModels[provider.id] : undefined;
  const catalogThinkingProvider = thinkingProviderForModel(
    provider,
    modelId,
    selectedModelCatalog,
  );
  const thinkingProvider = resolveComposerThinkingProvider({
    provider,
    modelId,
    activeSession,
    catalogThinkingProvider,
  });
  const selectedBinding = provider?.models.find((candidate) =>
    modelIdsMatch(candidate.id, modelId ?? ""),
  );
  // A draft without a session starts at the selected model's stored default
  // thinking level, clamped onto that binding's enabled ladder.
  const draftThinkingLevel = initialThinkingLevelForBinding(
    selectedBinding,
    thinkingProvider?.supportedThinkingLevels,
  );
  const sessionThinkingLevel =
    activeSession?.thinkingLevel ??
    (!activeSession ? draftConfiguration?.thinkingLevel : undefined) ??
    draftThinkingLevel;
  const configuredThinkingLevel = isThinkingLevel(sessionThinkingLevel)
    ? sessionThinkingLevel
    : "off";
  const availableThinkingLevels = providerThinkingLevels(thinkingProvider);
  const thinkingLevel = thinkingLevelForProvider(
    thinkingProvider,
    configuredThinkingLevel,
  );
  const thinkingLabel = thinkingLevelDisplayName(thinkingLevel, t);
  const modelLabel = modelId
    ? modelDisplayName(modelId, provider, selectedModelCatalog)
    : t("chat.model");
  const modelMenu = useComposerModelMenu({
    mode,
    activeSessionId,
    provider,
    modelId,
    thinkingProvider,
    thinkingLevel,
    controlsBlocked,
  });
  const modelReady = nativeSession
    ? activeSessionSummary.capabilities?.canPrompt === true
    : !!provider &&
      provider.enabled &&
      !!modelId &&
      (provider.hasSecret || provider.authKind === "none");
  const enterToSend = settings?.enterToSend ?? true;

  useEffect(() => {
    if (!controlsBlocked) return;
    setPermissionOpen(false);
  }, [controlsBlocked]);

  const submitController = useComposerSubmit({
    value,
    draftKey,
    activeSessionId,
    providerId: provider?.id,
    modelId,
    thinkingLevel,
    modelReady,
    sendBlocked,
    blockedReason: expert.blockedReason,
    isSteeringBlocked: expert.isSteeringBlocked,
    pasting,
    waitForPasting,
    activeFileReferences,
    t,
    sendPrompt,
    steerPrompt,
    showToast,
    draft,
  });
  enhancementInvalidateRef.current = submitController.invalidatePromptEnhancement;
  const {
    enhancingPrompt,
    enhancementUndoText,
    enhancementError,
    clearEnhancementError,
    enhancePrompt,
    undoPromptEnhancement,
  } = submitController;
  const submit: typeof submitController.submit = (mode) => {
    transformInvalidateRef.current?.();
    return submitController.submit(mode);
  };

  const composerAc = useComposerAutocomplete({
    value,
    cursor,
    composing,
    enabled: !inputBlocked,
  });

  const acceptCompletion = (index: number) => {
    const result = composerAc.accept(index);
    if (!result) return;
    invalidatePromptEnhancement();
    // File accept strips the @ token (empty insert) and used to store a
    // token-less chip above the textarea. Inline chips only paint when a
    // sentinel is in the draft, so Enter looked like the reference vanished.
    const acceptedFileReference = result.fileReference;
    if (!acceptedFileReference) {
      applyEditorDraft(result.value, fileReferencesRef.current, result.cursor);
      return;
    }
    const token = nextChipToken();
    const nextText =
      result.value.slice(0, result.cursor) + token + result.value.slice(result.cursor);
    applyEditorDraft(
      nextText,
      [
        ...fileReferencesRef.current,
        createFileReference(
          acceptedFileReference.path,
          acceptedFileReference.name,
          referenceSessionId,
          {
            kind: isImageFilePath(acceptedFileReference.path) ? "image" : "file",
            token,
          },
        ),
      ],
      result.cursor + token.length,
    );
  };

  // Keep the transcript's bottom reserve in sync with the composer's real
  // height (it grows with multi-line input) so the last message sits just
  // above the box instead of far below it.
  //
  // This is the single publisher of `--composer-dock-height`, and it is the
  // ordering contract every retained pane (ADR 0137) relies on:
  // draft restored -> editor resized -> this session's dock height published.
  // The effects above run first in this commit, so by the time this one runs the
  // dock is that session's final geometry. A pane places itself from the
  // publication instead of measuring the transitional dock on its own.
  useLayoutEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    // Setting a custom property on documentElement invalidates style for the
    // whole document, so an unchanged dock height is not republished; the
    // helper still records the session as the dock's owner, because a pane
    // waiting for this session must place itself even when the value matches.
    const publish = () => {
      publishComposerDockHeight(activeSessionId, el.getBoundingClientRect().height);
    };
    publish();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant, activeSessionId]);

  return (
    <div
      ref={dockRef}
      className={`composer-dock composer-dock-${variant}`}
      data-composer-dock={variant}
      style={composerContextStyle(composerContextUsage)}
    >
      <div className="composer-stack">
        <ComposerProgressRow changes={<ComposerChangesSummary compact />} />
        <PlanTaskStatusBar />
        {planCheckpoint?.status === "pending" ? (
          <PlanApprovalBar
            proposal={planCheckpoint}
            permissionMode={effectivePermissionMode}
          />
        ) : null}
        {pendingAsk ? (
          <AskToolCard request={pendingAsk} queued={queuedAsks} presentation={assistant ? "comparison" : "inline"} />
        ) : null}
        {expert.notice}
        {nativeReadOnly ? (
          <NativeSessionNotice reason={activeSessionSummary?.readOnlyReason} t={t} />
        ) : null}
        <ComposerStatus
          t={t}
          sessionId={activeSessionId ?? undefined}
          isRunning={isRunning}
          isAssistantSession={assistant}
          queuedPrompts={queuedPrompts}
          compactContext={compactContext}
          removeQueuedPrompt={removeQueuedPrompt}
          moveQueuedPrompt={moveQueuedPrompt}
          editQueuedPrompt={handleEditQueuedPrompt}
          sendQueuedNow={sendQueuedNow}
          approvalPending={approvalPending || expert.pending}
          enhancementError={enhancementError}
          clearEnhancementError={clearEnhancementError}
          droppedDirectories={droppedDirectories}
          openDroppedFolderAsProject={openDroppedFolderAsProject}
          insertDroppedDirectoryPaths={insertDroppedDirectoryPaths}
          dismissDroppedDirectories={dismissDroppedDirectories}
        />
        {assistant ? <AssistantReplyQuoteBanner sessionId={activeSessionId} /> : null}
        <div
          ref={composerShellRef}
          className={`composer-shell${assistant ? " assistant-simple-composer assistant-message-composer" : ""}${inputBlocked ? " is-gated" : ""}${
            cardPending ? " is-compact" : ""
          }${dropTargetActive ? " is-drop-target" : ""}`}
          onKeyDown={(event) => {
            if (assistant && event.key === "Escape" && activeSessionId && getAssistantReplyQuote(activeSessionId)) {
              event.preventDefault();
              clearAssistantReplyQuote(activeSessionId);
            }
          }}
          onMouseDown={(event) => {
            const target = event.target;
            if (!inputBlocked && event.button === 0 && target instanceof HTMLElement &&
              (target === event.currentTarget || target.matches(".composer-input-wrap, .composer-input-stage"))) {
              event.preventDefault();
              ref.current?.focus({ preventScroll: true });
            }
          }}
          onDragEnter={onComposerDragEnter}
          onDragOver={onComposerDragOver}
          onDragLeave={onComposerDragLeave}
          onDrop={onComposerDrop}
        >
          <ComposerImageAttachments controller={draft.imagePreview} onRemove={draft.removeImage} disabled={attachmentControlsBlocked} />
          <ComposerAttachmentRecovery controller={attachments} disabled={inputBlocked} />
          {inputFocused ? (
            <ComposerAutocomplete
              anchorRef={ref}
              positionAnchorRef={composerShellRef}
              ac={composerAc}
              onAccept={acceptCompletion}
            />
          ) : null}
          <ComposerInput
            suggestionSource={{ draft, session: activeSessionSummary, invalidatePromptEnhancement }}
            imagePreview={draft.imagePreview}
            inputRef={ref}
            value={value}
            placeholderText={assistant ? "发送消息" : placeholderText}
            placeholderKey={`${variant}-${placeholderIndex}-${placeholderText}`}
            inputBlocked={inputBlocked}
            pasting={pasting}
            enterToSend={enterToSend}
            runActive={runActive}
            composerAc={composerAc}
            onPaste={pasteClipboardFiles}
            onAcceptCompletion={acceptCompletion}
            onSubmit={(steering) => void submit(steering)}
            onInsertNewline={insertNewlineInEditor}
            onInput={handleInput}
            onCompositionStart={() => {
              transformInvalidateRef.current?.();
              setComposing(true);
            }}
            onCompositionEnd={(event) => {
              setComposing(false);
              draft.updateCursor(editorSelectionRange(event.currentTarget).start);
            }}
            onFocus={() => setInputFocused(true)}
            onBlur={() => {
              setInputFocused(false);
              persistDraft();
            }}
          />
          <ComposerToolbar
            transformSource={{ draft, invalidateRef: transformInvalidateRef, invalidatePromptEnhancement }}
            assistantSimple={Boolean(assistant)}
            sessionMessages={liveMessages}
            workspacePath={workspacePath}
            t={t}
            mode={mode}
            planningLive={planningLive}
            providerId={provider?.id}
            modelId={modelId}
            thinkingLevel={thinkingLevel}
            composerPermissionMode={composerPermissionMode}
            permissionOpen={permissionOpen}
            setPermissionOpen={setPermissionOpen}
            controlsBlocked={controlsBlocked}
            pasting={pasting}
            pickAndAttach={pickAndAttach}
            configureActiveSession={configureActiveSession}
            showToast={showToast}
            modelMenu={modelMenu}
            modelLabel={modelLabel}
            thinkingLabel={thinkingLabel}
            contextUsage={composerContextUsage ?? null}
            enhancementDraft={enhancementDraft}
            value={value}
            modelReady={modelReady}
            sendBlocked={sendBlocked}
            enhancingPrompt={enhancingPrompt}
            enhancementUndoText={enhancementUndoText}
            enhancePrompt={enhancePrompt}
            undoPromptEnhancement={undoPromptEnhancement}
            clearEnhancementError={clearEnhancementError}
            runActive={runActive || expert.pending}
            steeringBlocked={expert.pending}
            hasDraftContent={hasDraftContent}
            abort={abort}
            submit={submit}
          />
        </div>
      </div>
    </div>
  );
}
