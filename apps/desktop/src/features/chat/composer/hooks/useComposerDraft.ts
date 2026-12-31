import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import type { TFunction } from "i18next";
import {
  rewriteIdeographicCommaTrigger,
} from "@asterdesk/shared";
import { useAppStore } from "../../../../stores/app-store";
import { api } from "../../../../lib/api";
import type { ComposerDraftSnapshot } from "../../../../lib/composer-smart-stop";
import {
  HOME_DRAFT_KEY,
  captureComposerDraft,
  deleteComposerDraft,
  draftKeyForSession,
  draftOwnerSessionId,
  flushScheduledHomeDraftAdopt,
  pruneComposerDrafts,
  readComposerDraft,
  writeComposerDraft,
} from "../../../../lib/composer-draft-cache";
import {
  editorSelectionRange,
  createFileReference,
  isEditableTextReference,
  isPersistedScratchReference,
  paintEditorValue,
  readEditorValue,
  setEditorCaret,
  repaintEditorPreservingSelection,
  sameEditorReferences,
  type ComposerFileReference,
} from "../editor";
import type { ComposerPrefill } from "../model";
import { composerSuggestion } from "../plugins/suggestion-bridge";
import { useComposerImagePreview, type ComposerImagePreviewController } from "./useComposerImagePreview";

import { detachImageTokens, isImageReference } from "../image-attachments";

type ComposerSession = { id: string };

export type ComposerDraftController = {
  imagePreview: ComposerImagePreviewController;
  removeImage: (id: string) => void;
  ref: RefObject<HTMLDivElement | null>;
  draftKey: string;
  referenceSessionId: string;
  value: string;
  setValue: Dispatch<SetStateAction<string>>;
  valueRef: { current: string };
  editRevision: { current: number };
  cursor: number;
  setCursor: Dispatch<SetStateAction<number>>;
  composing: boolean;
  composingRef: { readonly current: boolean };
  setComposing: Dispatch<SetStateAction<boolean>>;
  inputFocused: boolean;
  setInputFocused: Dispatch<SetStateAction<boolean>>;
  placeholderIndex: number;
  fileReferences: ComposerFileReference[];
  setFileReferences: Dispatch<SetStateAction<ComposerFileReference[]>>;
  activeFileReferences: ComposerFileReference[];
  referenceByToken: Map<string, ComposerFileReference>;
  fileReferencesRef: { current: ComposerFileReference[] };
  referenceByTokenRef: { current: Map<string, ComposerFileReference> };
  removeChipByTokenRef: { current: (token: string, index?: number) => void };
  updateCursor: (next: number) => void;
  handleInput: (source: string, caret: number) => string;
  readLiveDraft: () => string;
  persistDraft: (key?: string) => void;
  paintCurrentDraft: (element: HTMLElement, nextValue: string) => void;
  commitEditorDom: () => void;
  insertNewlineInEditor: () => void;
  applyEditorDraft: (
    nextText: string,
    nextReferences: ComposerFileReference[],
    caret: number,
  ) => void;
  replaceFileReferences: (nextReferences: ComposerFileReference[]) => void;
  snapshotReferences: (sourceSessionId: string) => ComposerDraftSnapshot["fileReferences"];
  draftSnapshot: (text: string) => ComposerDraftSnapshot;
  clearDraftForKey: (key: string) => void;
  restoreDraftForKey: (key: string, snapshot: ComposerDraftSnapshot) => void;
};

type UseComposerDraftOptions = {
  variant: "home" | "docked";
  activeSessionId: string | null | undefined;
  workspacePath: string;
  sessions: readonly ComposerSession[];
  composerPrefill: {
    sessionId: string;
    text: string;
    fileReferences: ComposerDraftSnapshot["fileReferences"];
    onlyWhenEmpty?: boolean;
    appendIfNonEmpty?: boolean;
  } | null;
  clearComposerPrefill: () => void;
  prefill?: ComposerPrefill | null;
  t: TFunction;
  invalidatePromptEnhancement: () => void;
  inputBlocked: boolean;
};

/**
 * Own the contenteditable draft lifecycle and its session-scoped cache.
 * Attachments and submission consume this controller instead of reaching into
 * the DOM or duplicating draft switching rules.
 */
export function useComposerDraft({
  variant,
  activeSessionId,
  workspacePath,
  sessions,
  composerPrefill,
  clearComposerPrefill,
  prefill,
  t,
  invalidatePromptEnhancement,
  inputBlocked,
}: UseComposerDraftOptions): ComposerDraftController {
  const draftKey = draftKeyForSession(activeSessionId);
  const referenceSessionId = activeSessionId ?? "";
  const initialDraft = readComposerDraft(draftKey);
  const [value, setValue] = useState(() => initialDraft?.text ?? "");
  const [fileReferences, setFileReferences] = useState<ComposerFileReference[]>(() =>
    (initialDraft?.fileReferences ?? []).map((fileReference) =>
      createFileReferenceFromSnapshot(fileReference, referenceSessionId),
    ),
  );
  const [cursor, setCursor] = useState(() => initialDraft?.text.length ?? 0);
  // `onSelect` fires on every caret move; avoid re-rendering for an unchanged
  // cursor so autocomplete trigger detection stays quiet.
  const updateCursor = (next: number) =>
    setCursor((current) => (current === next ? current : next));
  const [composing, setComposing] = useState(false);
  const composingRef = useRef(false);
  composingRef.current = composing;
  const workspaceOwnerRef = useRef(draftKey);
  const [inputFocused, setInputFocused] = useState(false);
  const [placeholderIndex, setPlaceholderIndex] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const placeholderContextRef = useRef(`${variant}:${activeSessionId ?? HOME_DRAFT_KEY}`);
  const draftKeyRef = useRef(draftKey);

  // Keep one guidance copy stable until the user changes page or session.
  useEffect(() => {
    const nextContext = `${variant}:${activeSessionId ?? HOME_DRAFT_KEY}`;
    if (placeholderContextRef.current === nextContext) return;
    placeholderContextRef.current = nextContext;
    setPlaceholderIndex((current) => (current + 1) % 3);
  }, [activeSessionId, variant]);

  // Imperative edits may be undone before React commits either state.
  // A remounted editor resumes its own pending target's revision, never the
  // departing editor's. Only real edits advance it, not restoration on switch.
  const editRevision = useRef(composerSuggestion.draftRevision(referenceSessionId));
  const markEdited = useCallback((key = draftKeyRef.current) => {
    if (key === draftKeyRef.current) editRevision.current++;
    if (key !== HOME_DRAFT_KEY) composerSuggestion.draftEdited(draftOwnerSessionId(key));
  }, []);
  // External setters (for example, prompt enhancement and undo) are edits too.
  // Keep the raw React setters private for the owner-restoration path below.
  const editValue = useCallback<ComposerDraftController["setValue"]>(next => {
    markEdited();
    setValue(next);
  }, [markEdited]);
  const editReferences = useCallback<ComposerDraftController["setFileReferences"]>(next => {
    markEdited();
    setFileReferences(next);
  }, [markEdited]);
  const valueRef = useRef(value);
  valueRef.current = value;
  const fileReferencesRef = useRef(fileReferences);
  fileReferencesRef.current = fileReferences;
  const activeFileReferences = useMemo(
    () =>
      fileReferences.filter(
        (fileReference) => fileReference.sessionId === referenceSessionId,
      ),
    [fileReferences, referenceSessionId],
  );
  const referenceByToken = useMemo(() => {
    const map = new Map<string, ComposerFileReference>();
    for (const fileReference of activeFileReferences) {
      if (fileReference.token) map.set(fileReference.token, fileReference);
    }
    return map;
  }, [activeFileReferences]);
  const referenceByTokenRef = useRef(referenceByToken);
  referenceByTokenRef.current = referenceByToken;
  const imagePreview = useComposerImagePreview({ references: fileReferences, value, sessionId: referenceSessionId, editorRef: ref });
  const removeChipByTokenRef = useRef<(token: string, index?: number) => void>(() => {});
  const expandTextReferenceRef = useRef<(token: string) => void>(() => {});
  const pendingEditorCaretRef = useRef<number | null>(
    initialDraft?.text ? initialDraft.text.length : null,
  );
  // `null` forces the first paint because React does not render children into
  // the contenteditable. Native typing keeps the value synchronized without
  // rewriting the DOM or disturbing the caret.
  const editorValueRef = useRef<string | null>(null);
  // A large text paste changes the token-to-reference map asynchronously. The
  // editor text can stay identical while its sentinel must be repainted as a
  // file chip, so the paint guard tracks both inputs.
  const editorReferenceMapRef = useRef<Map<string, ComposerFileReference> | null>(null);

  const readLiveDraft = () =>
    ref.current ? readEditorValue(ref.current) : valueRef.current;
  const persistDraft = (key = draftKeyRef.current) =>
    captureComposerDraft(key, readLiveDraft(), fileReferencesRef.current);

  const paintCurrentDraft = (element: HTMLElement, nextValue: string) => {
    const references = referenceByTokenRef.current;
    paintEditorValue(
      element,
      nextValue,
      references,
      (name) => t("chat.removeFileReference", { name }),
      (token, index) => removeChipByTokenRef.current(token, index),
      (token) => expandTextReferenceRef.current(token),
    );
    editorValueRef.current = nextValue;
    editorReferenceMapRef.current = references;
  };

  useLayoutEffect(() => {
    const previousKey = draftKeyRef.current;
    if (previousKey !== draftKey) {
      invalidatePromptEnhancement();
      // Capture the outgoing native DOM before any paint for the new owner.
      persistDraft(previousKey);
      if (previousKey === HOME_DRAFT_KEY) flushScheduledHomeDraftAdopt(draftKey);
      const nextDraft = readComposerDraft(draftKey);
      const restoredReferences = nextDraft?.fileReferences.map((fileReference) =>
        createFileReferenceFromSnapshot(fileReference, referenceSessionId),
      ) ?? [];
      const restoredText = nextDraft?.text ?? "";
      const detached = detachImageTokens(restoredText, restoredReferences, restoredText.length);
      const nextValue = detached.text;
      const nextReferences: ComposerFileReference[] = detached.references;
      // Publish and paint together, before Composer focuses this editor or
      // any later effect reads it. A passive effect leaves the old DOM editable
      // under the new session and can save a deletion back to the old owner.
      valueRef.current = nextValue;
      fileReferencesRef.current = nextReferences;
      referenceByTokenRef.current = new Map(nextReferences.flatMap((reference) =>
        reference.token ? [[reference.token, reference] as const] : [],
      ));
      draftKeyRef.current = draftKey;
      editRevision.current = composerSuggestion.draftRevision(referenceSessionId);
      composingRef.current = false;
      setComposing(false);
      pendingEditorCaretRef.current = detached.caret;
      if (ref.current) {
        paintCurrentDraft(ref.current, nextValue);
        setEditorCaret(ref.current, detached.caret);
        pendingEditorCaretRef.current = null;
      }
      setValue(nextValue);
      setFileReferences(nextReferences);
      setCursor(detached.caret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- owner transitions use live refs
  }, [draftKey, referenceSessionId]);

  useLayoutEffect(() => {
    // The owner effect may have restored a draft in this commit while this
    // effect still closes over the departing owner's React state.
    if (value !== valueRef.current || fileReferences !== fileReferencesRef.current) return;
    const element = ref.current;
    if (!element) return;
    // Async attachment persistence and thumbnail updates may rerender the
    // composer while an IME has an uncommitted composition in the DOM.
    // Repainting contenteditable at that point destroys the composition and
    // leaves only the pinyin text behind. The next composition state change
    // retries the sync after the IME has committed.
    if (composingRef.current) return;
    if (fileReferences.some((reference) => isImageReference(reference) && reference.token)) {
      const detached = detachImageTokens(value, fileReferences, pendingEditorCaretRef.current ?? cursor);
      valueRef.current = detached.text;
      fileReferencesRef.current = detached.references;
      pendingEditorCaretRef.current = detached.caret;
      editorValueRef.current = null;
      editorReferenceMapRef.current = null;
      setValue(detached.text);
      setCursor(detached.caret);
      setFileReferences(detached.references);
      return;
    }
    if (
      editorValueRef.current === value &&
      sameEditorReferences(editorReferenceMapRef.current, referenceByToken)
    ) {
      return;
    }
    const pendingCaret = pendingEditorCaretRef.current;
    if (pendingCaret === null) {
      repaintEditorPreservingSelection(element, () => paintCurrentDraft(element, value));
    } else {
      // Restoring a different session's draft already supplies its caret.
      // Applying the outgoing selection first forces a redundant layout.
      paintCurrentDraft(element, value);
      pendingEditorCaretRef.current = null;
      setEditorCaret(element, pendingCaret);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callback closes over refs
  }, [value, referenceByToken, composing]);

  useEffect(() => {
    const handler = () => {
      const element = ref.current;
      if (!element) return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const anchor = selection.anchorNode;
      if (anchor && !element.contains(anchor)) return;
      const { start } = editorSelectionRange(element);
      updateCursor(start);
    };
    document.addEventListener("selectionchange", handler);
    return () => document.removeEventListener("selectionchange", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- updateCursor is stable
  }, []);

  const removeChipByToken = (token: string, sourceIndex?: number) => {
    const element = ref.current;
    if (!element) return;
    const source = readEditorValue(element);
    const index = sourceIndex ?? source.indexOf(token);
    if (index === -1) return;
    const next = source.slice(0, index) + source.slice(index + token.length);
    invalidatePromptEnhancement();
    // Leave the DOM value stale so the layout effect removes the chip.
    pendingEditorCaretRef.current = index;
    markEdited();
    setValue(next);
    setCursor(index);
    setFileReferences((current) =>
      current.filter((fileReference) => fileReference.token !== token),
    );
  };
  removeChipByTokenRef.current = removeChipByToken;

  /** Commit a native contenteditable input while preserving IME correction. */
  const handleInput = (source: string, caret: number): string => {
    markEdited();
    const nextValue =
      valueRef.current === ""
        ? rewriteIdeographicCommaTrigger(source)
        : source;
    invalidatePromptEnhancement();
    if (nextValue === source) {
      editorValueRef.current = nextValue;
      editorReferenceMapRef.current = referenceByTokenRef.current;
    } else {
      // Leave the DOM value stale so the sync effect repaints the substituted
      // trigger and restores the caret after it.
      pendingEditorCaretRef.current = caret;
      editorReferenceMapRef.current = null;
    }
    valueRef.current = nextValue;
    setValue(nextValue);
    setFileReferences((current) => {
      const next = current.filter(
        (fileReference) =>
          !fileReference.token || nextValue.includes(fileReference.token),
      );
      return next.length === current.length ? current : next;
    });
    updateCursor(caret);
    return nextValue;
  };

  /** Commit a manual DOM edit back into React state (no input event fires). */
  const commitEditorDom = () => {
    const element = ref.current;
    if (!element) return;
    markEdited();
    const nextValue = readEditorValue(element);
    const { start } = editorSelectionRange(element);
    invalidatePromptEnhancement();
    editorValueRef.current = nextValue;
    editorReferenceMapRef.current = referenceByTokenRef.current;
    valueRef.current = nextValue;
    setValue(nextValue);
    setFileReferences((current) => {
      const next = current.filter(
        (fileReference) =>
          !fileReference.token || nextValue.includes(fileReference.token),
      );
      return next.length === current.length ? current : next;
    });
    updateCursor(start);
  };

  /** Enter inserts a bare newline text node so the draft round-trips. */
  const insertNewlineInEditor = () => {
    const element = ref.current;
    if (!element) return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return;
    const range = selection.getRangeAt(0);
    if (!element.contains(range.startContainer) || !element.contains(range.endContainer)) return;
    range.deleteContents();
    const node = document.createTextNode("\n");
    range.insertNode(node);
    const after = document.createRange();
    after.setStart(node, 1);
    after.collapse(true);
    selection.removeAllRanges();
    selection.addRange(after);
    commitEditorDom();
  };

  useEffect(() => {
    if (draftKeyRef.current !== draftKey || composingRef.current) return;
    captureComposerDraft(draftKey, valueRef.current, fileReferencesRef.current);
  }, [draftKey, value, fileReferences, composing]);

  useEffect(() => {
    pruneComposerDrafts([
      HOME_DRAFT_KEY,
      draftKey,
      ...sessions.map((session) => session.id),
    ]);
  }, [draftKey, sessions]);

  useLayoutEffect(() => {
    return () => {
      persistDraft(draftKeyRef.current);
    };
  }, []);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        persistDraft();
        return;
      }
      const element = ref.current;
      if (!element) return;
      const live = readEditorValue(element);
      const expected = valueRef.current;
      if (live === expected) return;
      if (!live && expected) {
        paintCurrentDraft(element, expected);
        setEditorCaret(element, expected.length);
        return;
      }
      commitEditorDom();
    };
    const onWindowBlur = () => persistDraft();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onVisibility);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onVisibility);
      window.removeEventListener("blur", onWindowBlur);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callbacks close over refs
  }, []);

  useEffect(() => {
    const ownerChanged = workspaceOwnerRef.current !== draftKey;
    workspaceOwnerRef.current = draftKey;
    // A restored owner's references belong to its own workspace; a session
    // switch must not treat them as stale references from the old workspace.
    if (ownerChanged) return;
    const keepReference = (fileReference: ComposerFileReference) =>
      isPersistedScratchReference(fileReference.path) || fileReference.path.startsWith("pending://clipboard/");
    const current = fileReferencesRef.current;
    const kept = current.filter(keepReference);
    if (kept.length === current.length) return;
    const droppedTokens = new Set(
      current
        .filter((fileReference) => !keepReference(fileReference))
        .flatMap((fileReference) =>
          fileReference.token ? [fileReference.token] : [],
        ),
    );
    if (droppedTokens.size > 0) {
      const element = ref.current;
      const source = element ? readEditorValue(element) : valueRef.current;
      const caret = element ? editorSelectionRange(element).start : source.length;
      let nextValue = "";
      let nextCaret = caret;
      let index = 0;
      for (const char of Array.from(source)) {
        if (droppedTokens.has(char)) {
          if (index < caret) nextCaret -= char.length;
        } else {
          nextValue += char;
        }
        index += char.length;
      }
      const nextIndex = Math.max(0, Math.min(nextCaret, nextValue.length));
      pendingEditorCaretRef.current = nextIndex;
      setValue(nextValue);
      setCursor(nextIndex);
    }
    setFileReferences(kept);
  }, [workspacePath, draftKey]);

  useEffect(() => {
    if (!composerPrefill || composerPrefill.sessionId !== activeSessionId) return;
    // A queue edit waits for durable cancellation. Keep its prefill pending if
    // the user typed/attached something during that IO instead of losing either draft.
    const liveDraft = readLiveDraft();
    if (composerPrefill.onlyWhenEmpty && (liveDraft.trim() || activeFileReferences.length)) return;
    markEdited();
    if (composerPrefill.appendIfNonEmpty && liveDraft.trim()) {
      setValue(`${liveDraft.trimEnd()}\n${composerPrefill.text}`);
    } else {
      setValue(composerPrefill.text);
    }
    if (!composerPrefill.appendIfNonEmpty || composerPrefill.fileReferences.length > 0) {
      setFileReferences((current) => [
        ...current.filter(
          (fileReference) => fileReference.sessionId !== composerPrefill.sessionId,
        ),
        ...composerPrefill.fileReferences.map((fileReference) =>
          createFileReferenceFromSnapshot(fileReference, composerPrefill.sessionId),
        ),
      ]);
    }
    clearComposerPrefill();
    requestAnimationFrame(() => {
      const element = ref.current;
      if (!element) return;
      element.focus();
      setEditorCaret(element, readEditorValue(element).length);
    });
  }, [activeSessionId, composerPrefill, clearComposerPrefill, value, fileReferences]);

  useEffect(() => {
    if (!prefill?.text) return;
    markEdited();
    setValue(prefill.text);
    setFileReferences([]);
    requestAnimationFrame(() => {
      const element = ref.current;
      if (!element) return;
      element.focus();
      setEditorCaret(element, readEditorValue(element).length);
    });
  }, [prefill]);

  const applyEditorDraft = (
    nextText: string,
    nextReferences: ComposerFileReference[],
    caret: number,
  ) => {
    const editor = ref.current;
    const wasFocused = editor ? document.activeElement === editor : false;
    const detached = detachImageTokens(nextText, nextReferences, caret);
    nextText = detached.text;
    nextReferences = detached.references;
    caret = detached.caret;
    markEdited();
    // A token may now refer to a different attachment even when text is equal.
    editorValueRef.current = null;
    editorReferenceMapRef.current = null;
    // Keep imperative reads in sync before React commits the state update;
    // paste completion can be followed immediately by submit or draft capture.
    valueRef.current = nextText;
    fileReferencesRef.current = nextReferences;
    pendingEditorCaretRef.current = caret;
    setValue(nextText);
    setCursor(caret);
    setFileReferences(nextReferences);
    requestAnimationFrame(() => {
      const element = ref.current;
      if (!element) return;
      // Pasting an image is followed by asynchronous scratch-file work. Do
      // not steal focus back from text the user entered while that work was
      // pending, and do not rewind a newer caret position when the DOM has
      // already changed.
      if (!wasFocused) element.focus();
      if (document.activeElement === element && readEditorValue(element) === nextText) {
        setEditorCaret(element, caret);
      }
    });
  };

  const replaceFileReferences = (nextReferences: ComposerFileReference[]) => {
    const currentText = valueRef.current;
    const normalized = nextReferences.map((reference) => {
      if (
        !isImageReference(reference) ||
        !reference.token ||
        currentText.includes(reference.token)
      ) {
        return reference;
      }
      const { token: _token, ...withoutToken } = reference;
      return withoutToken;
    });
    markEdited();
    fileReferencesRef.current = normalized;
    setFileReferences(normalized);
  };

  const expandTextReference = async (token: string) => {
    if (inputBlocked) return;
    const reference = referenceByTokenRef.current.get(token);
    const editor = ref.current;
    if (!reference || !isEditableTextReference(reference) || !editor) return;
    if (!readEditorValue(editor).includes(token)) return;
    const sourceSessionId = reference.sessionId;
    try {
      const result = await api.fsRead(reference.path, reference.mimeType);
      if (result.kind !== "text" || result.content === undefined) {
        const message =
          result.kind === "tooLarge"
            ? t("panel.files.tooLarge")
            : result.kind === "binary"
              ? t("panel.files.binary")
              : t("panel.files.error");
        useAppStore.getState().showToast(message, { variant: "error" });
        return;
      }
      const liveEditor = ref.current;
      const liveReference = referenceByTokenRef.current.get(token);
      if (
        !liveEditor ||
        (useAppStore.getState().activeSessionId ?? "") !== sourceSessionId ||
        !liveReference ||
        liveReference.sessionId !== sourceSessionId ||
        liveReference.path !== reference.path
      ) {
        return;
      }
      const source = readEditorValue(liveEditor);
      const index = source.indexOf(token);
      if (index === -1) return;
      const nextText =
        source.slice(0, index) + result.content + source.slice(index + token.length);
      const nextReferences = fileReferencesRef.current.filter(
        (fileReference) => fileReference.token !== token,
      );
      invalidatePromptEnhancement();
      applyEditorDraft(nextText, nextReferences, index + result.content.length);
    } catch (error) {
      useAppStore.getState().showToast(
        error instanceof Error ? error.message : String(error),
        { variant: "error" },
      );
    }
  };
  expandTextReferenceRef.current = expandTextReference;

  const snapshotReferences = (sourceSessionId: string) =>
    fileReferencesRef.current
      .filter((fileReference) => fileReference.sessionId === sourceSessionId)
      .map(({ path, name, kind, mimeType, token }) => ({
        path,
        name,
        kind,
        ...(mimeType ? { mimeType } : {}),
        ...(token ? { token } : {}),
      }));

  const clearDraftForKey = (key: string) => {
    invalidatePromptEnhancement();
    markEdited(key);
    deleteComposerDraft(key);
    const currentKey = draftKeyForSession(useAppStore.getState().activeSessionId);
    if (currentKey !== key) return;
    valueRef.current = "";
    if (ref.current) paintCurrentDraft(ref.current, "");
    setValue("");
    const owner = draftOwnerSessionId(key);
    // A rejected send can resume before React commits the cleared state.
    const remaining = fileReferencesRef.current.filter((reference) => reference.sessionId !== owner);
    fileReferencesRef.current = remaining;
    setFileReferences(remaining);
    setCursor(0);
  };

  const restoreDraftForKey = (key: string, snapshot: ComposerDraftSnapshot) => {
    const currentActiveSessionId = useAppStore.getState().activeSessionId;
    const currentKey = draftKeyForSession(currentActiveSessionId);
    if (currentKey !== key) {
      const cached = readComposerDraft(key);
      if (!cached?.text && !cached?.fileReferences.length) {
        markEdited(key);
        writeComposerDraft(key, snapshot);
      }
      return;
    }
    if (valueRef.current.trim()) return;
    if (fileReferencesRef.current.some((reference) => reference.sessionId === (currentActiveSessionId ?? ""))) return;
    const sessionId = currentActiveSessionId ?? "";
    markEdited(key);
    setValue(snapshot.text);
    setFileReferences((current) => [
      ...current.filter((fileReference) => fileReference.sessionId !== sessionId),
      ...snapshot.fileReferences.map((fileReference) =>
        createFileReferenceFromSnapshot(fileReference, sessionId),
      ),
    ]);
    setCursor(snapshot.text.length);
  };

  const draftSnapshot = (text: string): ComposerDraftSnapshot => ({
    text: text.trim(),
    // Persistence can finish before React commits. Keep the caller's text,
    // but resolve attachment metadata from the same owner's live references.
    fileReferences: fileReferencesRef.current
      .filter(
        (fileReference) =>
          fileReference.sessionId === referenceSessionId &&
          (!fileReference.token || text.includes(fileReference.token)),
      )
      .map(({ path, name, kind, mimeType, token }) => ({
        path,
        name,
        kind,
        ...(mimeType ? { mimeType } : {}),
        ...(token ? { token } : {}),
      })),
  });

  return {
    imagePreview,
    removeImage: (id) => {
      if (inputBlocked) return;
      invalidatePromptEnhancement();
      markEdited();
      setFileReferences((current) => current.filter((reference) => reference.id !== id));
      ref.current?.focus();
    },
    ref,
    draftKey,
    referenceSessionId,
    value,
    setValue: editValue,
    valueRef,
    editRevision,
    cursor,
    setCursor,
    composing,
    composingRef,
    setComposing,
    inputFocused,
    setInputFocused,
    placeholderIndex,
    fileReferences,
    setFileReferences: editReferences,
    activeFileReferences,
    referenceByToken,
    fileReferencesRef,
    referenceByTokenRef,
    removeChipByTokenRef,
    updateCursor,
    handleInput,
    readLiveDraft,
    persistDraft,
    paintCurrentDraft,
    commitEditorDom,
    insertNewlineInEditor,
    applyEditorDraft,
    replaceFileReferences,
    snapshotReferences,
    draftSnapshot,
    clearDraftForKey,
    restoreDraftForKey,
  };
}

function createFileReferenceFromSnapshot(
  fileReference: ComposerDraftSnapshot["fileReferences"][number],
  sessionId: string,
): ComposerFileReference {
  return createFileReference(
    fileReference.path,
    fileReference.name,
    sessionId,
    fileReference,
  );
}
