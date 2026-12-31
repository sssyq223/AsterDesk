import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent as ReactDragEvent } from "react";
import type { TFunction } from "i18next";
import { browserElementFileName, type BrowserElementAttachment } from "@asterdesk/shared";
import { onComposerBrowserElement, type SaveBrowserElement } from "../browser-element-attachment";
import { materializeDraftSession, useAppStore } from "../../../../stores/app-store";
import { api } from "../../../../lib/api";
import { readComposerPasteFile } from "../../../../lib/composer-paste-file";
import {
  HOME_DRAFT_KEY,
  deleteComposerDraft,
  readComposerDraft,
  writeComposerDraft,
} from "../../../../lib/composer-draft-cache";
import {
  composerDropItems,
  hasComposerFileDrag,
  type ComposerDropItem,
} from "../../../../lib/composer-drop";
import type { ComposerDraftSnapshot } from "../../../../lib/composer-smart-stop";
import {
  clipboardFiles,
  clipboardImageDataUrl,
  createFileReference,
  editorSelectionRange,
  formatDroppedDirectoryPath,
  insertClipboardText,
  nextChipToken,
  normalizeClipboardLineEndings,
  preferClipboardText,
  readEditorValue,
  type ComposerFileReference,
} from "../editor";
import type { ComposerDraftController } from "./useComposerDraft";
import { pasteSessionReferences } from "../session-reference-clipboard";

type UseComposerAttachmentsOptions = {
  inputBlocked: boolean;
  activeSessionId: string | null | undefined;
  draftKey: string;
  largePasteThreshold: number;
  t: TFunction;
  draft: Pick<
    ComposerDraftController,
    | "ref"
    | "valueRef"
    | "fileReferencesRef"
    | "composingRef"
    | "applyEditorDraft"
    | "replaceFileReferences"
    | "snapshotReferences"
    | "commitEditorDom"
  >;
};

type PasteTask = {
  owner: string;
  status: "saving" | "failed";
  run: () => Promise<void>;
  files: File[];
  references: ComposerFileReference[];
};

export type AttachmentRecovery = {
  path: string;
  name: string;
  status: "saving" | "failed" | "unavailable";
};
export type ComposerAttachmentsController = {
  pasting: boolean;
  pasteBlocksInput: boolean;
  waitForPasting: () => Promise<void> | null;
  recovery: AttachmentRecovery[];
  retryAttachment: (path: string) => Promise<void>;
  removePendingAttachment: (path: string) => void;
  dropTargetActive: boolean;
  setDropTargetActive: (active: boolean) => void;
  droppedDirectories: ComposerDropItem[];
  pickAndAttach: () => Promise<void>;
  pasteClipboardFiles: (event: ClipboardEvent<HTMLDivElement>) => void;
  attachDroppedItems: (items: ComposerDropItem[]) => Promise<void>;
  handleDroppedItems: (files: ComposerDropItem[], directories: ComposerDropItem[]) => void;
  onComposerDragEnter: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDragLeave: (event: ReactDragEvent<HTMLDivElement>) => void;
  onComposerDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
  openDroppedFolderAsProject: () => Promise<void>;
  insertDroppedDirectoryPaths: () => void;
  dismissDroppedDirectories: () => void;
};

/**
 * Coordinate native file import, clipboard persistence, and folder drops.
 * This keeps asynchronous attachment work out of the composer container while
 * preserving the existing session-owned draft handoff rules.
 */
export function useComposerAttachments({
  inputBlocked,
  activeSessionId,
  draftKey,
  largePasteThreshold,
  t,
  draft,
}: UseComposerAttachmentsOptions): ComposerAttachmentsController {
  const [pasting, setPasting] = useState(false);
  const [pasteBlocksInput, setPasteBlocksInput] = useState(false);
  const [dropTargetActive, setDropTargetActive] = useState(false);
  const [droppedDirectories, setDroppedDirectories] = useState<ComposerDropItem[]>([]);
  const isInputBlocked = inputBlocked || pasting;
  const pasteWaitRef = useRef<Promise<void> | null>(null);
  const pasteResolveRef = useRef<(() => void) | null>(null);
  const pendingPasteCountRef = useRef(0);
  // Files and retry closures are renderer memory only, never draft snapshots.
  const tasks = useRef(new Map<string, PasteTask>());
  const mounted = useRef(true);
  const [, refreshRecovery] = useState(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; tasks.current.clear(); };
  }, []);
  useEffect(() => {
    const owner = activeSessionId ?? "";
    const references = draft.fileReferencesRef.current;
    let changed = false;
    const restored = references.map((reference) => {
      const task = tasks.current.get(reference.path);
      if (!task || reference.sessionId !== owner || reference.previewUrl) return reference;
      const index = task.references.findIndex((item) => item.path === reference.path);
      if (index < 0 || !isClipboardImage(task.files[index])) return reference;
      changed = true;
      return { ...reference, id: task.references[index].id, previewUrl: URL.createObjectURL(task.files[index]) };
    });
    if (changed) draft.replaceFileReferences(restored);
    for (const [path, task] of tasks.current) {
      const ownerReferences = task.owner === owner ? references : readComposerDraft(task.owner || HOME_DRAFT_KEY)?.fileReferences;
      if (!ownerReferences?.some((reference) => reference.path === path)) tasks.current.delete(path);
    }
  });
  const retryAttachment = async (path: string) => {
    const task = tasks.current.get(path);
    if (inputBlocked || !task || task.status === "saving" || task.owner !== (useAppStore.getState().activeSessionId ?? "")) return;
    const reference = draft.fileReferencesRef.current.find((item) => item.path === path);
    const text = draft.ref.current ? readEditorValue(draft.ref.current) : draft.valueRef.current;
    if (!reference || (reference.token && !text.includes(reference.token))) return;
    task.status = "saving"; // Synchronous singleflight, including same-tick double clicks.
    beginPasteWait();
    setPasting(true);
    refreshRecovery((value) => value + 1);
    await task.run();
  };
  const removePendingAttachment = (path: string) => {
    if (inputBlocked) return;
    const reference = draft.fileReferencesRef.current.find((item) => item.path === path);
    if (!reference || reference.sessionId !== (useAppStore.getState().activeSessionId ?? "")) return;
    tasks.current.delete(path);
    const references = draft.fileReferencesRef.current.filter((item) => item.path !== path);
    if (reference.token) {
      const text = draft.ref.current ? readEditorValue(draft.ref.current) : draft.valueRef.current;
      const nextText = text.replaceAll(reference.token, "");
      draft.applyEditorDraft(nextText, references, nextText.length);
    } else draft.replaceFileReferences(references);
  };
  const beginPasteWait = () => {
    pendingPasteCountRef.current += 1;
    if (pasteWaitRef.current) return;
    pasteWaitRef.current = new Promise<void>((resolve) => {
      pasteResolveRef.current = resolve;
    });
  };
  const finishPasteWait = () => {
    pasteResolveRef.current?.();
    pasteResolveRef.current = null;
    pasteWaitRef.current = null;
  };
  const finishPasteAsync = () => {
    // Yield one task so a keystroke that arrives with the save completion is
    // handled before the composer status rerender.
    window.setTimeout(() => {
      pendingPasteCountRef.current = Math.max(0, pendingPasteCountRef.current - 1);
      if (pendingPasteCountRef.current > 0) return;
      setPasting(false);
      setPasteBlocksInput(false);
      finishPasteWait();
    }, 0);
  };
  const waitForPasting = useCallback(
    () => pasteWaitRef.current,
    [],
  );

  const snapshotReferences = (sourceSessionId: string) =>
    draft.snapshotReferences(sourceSessionId);

  const pickAndAttach = async () => {
    try {
      // The picker accepts regular files; the importer classifies images from
      // MIME/extension metadata after selection.
      const result = await api.pickFiles();
      if (result.canceled || !result.token || isInputBlocked) return;

      const editor = draft.ref.current;
      const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
      const { start: selectionStart, end: selectionEnd } = editor
        ? editorSelectionRange(editor)
        : { start: sourceValue.length, end: sourceValue.length };
      const sourceSessionId = activeSessionId;
      const sourceDraftKey = draftKey;
      const previousReferences = snapshotReferences(sourceSessionId ?? "");
      beginPasteWait();
      setPasting(true);
      setPasteBlocksInput(true);
      try {
        // A picker action is real input, so a home draft gets a durable owner
        // before native paths are copied into scratch.
        const sessionId = sourceSessionId ?? (await materializeDraftSession());
        if (!sessionId) throw new Error("session unavailable");
        const imported = await api.importFiles(sessionId, result.token);
        const chips = imported.files.map((file) => {
          const token = nextChipToken();
          return {
            token,
            reference: createFileReference(file.path, file.name, sessionId, {
              kind: file.kind,
              mimeType: file.mimeType,
              token,
            }),
          };
        });
        if (!chips.length) return;
        const inserted = chips.map((chip) => chip.token).join("");
        const nextText =
          sourceValue.slice(0, selectionStart) +
          inserted +
          sourceValue.slice(selectionEnd);
        const nextReferences = [
          ...previousReferences.map((reference) =>
            createFileReference(reference.path, reference.name, sessionId, reference),
          ),
          ...chips.map((chip) => chip.reference),
        ];
        writeComposerDraft(sessionId, {
          text: nextText,
          fileReferences: [
            ...previousReferences,
            ...chips.map((chip) => toDraftReference(chip.reference)),
          ],
        });
        const currentSessionId = useAppStore.getState().activeSessionId;
        if (currentSessionId === sessionId) {
          draft.applyEditorDraft(nextText, nextReferences, selectionStart + inserted.length);
        } else if (sourceDraftKey === HOME_DRAFT_KEY) {
          deleteComposerDraft(HOME_DRAFT_KEY);
        }
        showToast(t, "chat.filesAttached", { count: chips.length }, "success");
      } finally {
        finishPasteAsync();
      }
    } catch (error) {
      showErrorToast(t, error);
    }
  };

  const pasteClipboardFiles = async (event: ClipboardEvent<HTMLDivElement>) => {
    if (inputBlocked || pasteBlocksInput) { event.preventDefault(); return; }
    // React clears currentTarget after dispatch: capture it before any await.
    const editor = event.currentTarget;
    const pasteSessionId = useAppStore.getState().activeSessionId;
    const text = event.clipboardData.getData("text/plain");
    const html = event.clipboardData.getData("text/html");
    let pastedFiles = clipboardFiles(event.clipboardData);
    // Electron's native clipboard exposes the image as a file on most paste
    // targets. Keep a deterministic fallback for contenteditable targets that
    // expose only the HTML representation.
    const combinedImageUrl = clipboardImageDataUrl(html);
    let beforeDecode: { start: number; end: number; text: string; composing: boolean } | undefined;
    if (combinedImageUrl && !pastedFiles.some((file) => isClipboardImage(file))) {
      beforeDecode = {
        ...editorSelectionRange(editor),
        text: readEditorValue(editor),
        composing: draft.composingRef.current,
      };
      event.preventDefault();
      beginPasteWait();
      setPasting(true);
      try {
        const response = await fetch(combinedImageUrl);
        if (response.ok) {
          const blob = await response.blob();
          pastedFiles = [
            ...pastedFiles,
            new File([blob], "pasted-message-image.png", {
              type: blob.type || "image/png",
            }),
          ];
        }
      } catch {
        // Continue with the native clipboard files, if any.
      } finally {
        finishPasteAsync();
      }
    }
    if (useAppStore.getState().activeSessionId !== pasteSessionId || draft.ref.current !== editor) return;
    const files = preferClipboardText(text, pastedFiles, api.getDroppedFilePath, html)
      ? []
      : pastedFiles;
    if (!files.length && pasteSessionReferences(editor, text, draft)) {
      event.preventDefault();
      return;
    }
    const textLength = Array.from(text).length;
    const isLargeTextPaste = !files.length && textLength > largePasteThreshold;
    if (isLargeTextPaste || files.length) {
      event.preventDefault();
      const { start: selectionStart, end: selectionEnd } = editorSelectionRange(editor);
      const sourceValue = readEditorValue(editor);
      const sourceSessionId = activeSessionId;
      const sourceDraftKey = draftKey;
      const previousReferences = snapshotReferences(sourceSessionId ?? "");
      beginPasteWait();
      setPasting(true);
      if (isLargeTextPaste) setPasteBlocksInput(true);
      // A persistence snapshot omits ids and blob URLs. Reuse live references
      // so another paste never remounts or revokes an existing thumbnail.
      const previousDraftReferences = draft.fileReferencesRef.current.filter(
        (reference) => reference.sessionId === (sourceSessionId ?? ""),
      );
      const immediateChips = files.map((file) => {
        const token = nextChipToken();
        const image = isClipboardImage(file);
        return {
          token,
          reference: createFileReference(
            `pending://clipboard/${crypto.randomUUID()}`,
            file.name || "pasted-image",
            sourceSessionId ?? "",
            {
              kind: image ? "image" : "file",
              mimeType: file.type || undefined,
              ...(image ? { previewUrl: URL.createObjectURL(file) } : { token }),
            },
          ),
        };
      });
      const immediateInserted = immediateChips.map((chip) => chip.reference.token ?? "").join("");
      // A decoded HTML image may arrive after the user changed the selection or started typing.
      const replaceImageSelection = files.length > 0 && !immediateInserted && selectionStart < selectionEnd &&
        !draft.composingRef.current && (!beforeDecode || (
          !beforeDecode.composing && beforeDecode.text === sourceValue &&
          beforeDecode.start === selectionStart && beforeDecode.end === selectionEnd
        ));
      const immediateText = immediateInserted || replaceImageSelection
        ? sourceValue.slice(0, selectionStart) + immediateInserted + sourceValue.slice(selectionEnd)
        : sourceValue;
      if (files.length) {
        // Paint the clipboard File as soon as the paste event arrives. The
        // secure IPC save continues in the background while the user already
        // sees the thumbnail.
        const references = [...previousDraftReferences, ...immediateChips.map((chip) => chip.reference)];
        if (immediateInserted || replaceImageSelection) {
          const nextReferences = replaceImageSelection
            ? references.filter((reference) => !reference.token || immediateText.includes(reference.token))
            : references;
          draft.applyEditorDraft(immediateText, nextReferences, selectionStart + immediateInserted.length);
        } else {
          // Leave a collapsed caret, composing DOM, or newer selection untouched.
          draft.replaceFileReferences(references);
        }
      }
      let sessionId = sourceSessionId;
      let materialization: ReturnType<typeof materializeDraftSession> | undefined;
      let retainedPayload: Awaited<ReturnType<typeof readComposerPasteFile>>[] | undefined;
      let retainedIndices: number[] = [];
      const filePayloads = new Map<number, ReturnType<typeof readComposerPasteFile>>();
      const task: PasteTask = {
        owner: sourceSessionId ?? "", status: "saving", files,
        references: immediateChips.map((chip) => chip.reference), run: async () => {},
      };
      const run = async (initialDraftText?: string) => {
        try {
          // Deleted placeholders must not be read or persisted on a retry.
          const liveOwner = mounted.current && (useAppStore.getState().activeSessionId ?? "") === task.owner;
          const references = liveOwner
            ? draft.fileReferencesRef.current.filter((reference) => reference.sessionId === task.owner)
            : readComposerDraft(task.owner || HOME_DRAFT_KEY)?.fileReferences ?? [];
          const ownerText = liveOwner
            ? (initialDraftText ?? (draft.ref.current ? readEditorValue(draft.ref.current) : draft.valueRef.current))
            : readComposerDraft(task.owner || HOME_DRAFT_KEY)?.text ?? "";
          const eligibleIndices = immediateChips.flatMap((chip, index) =>
            references.some((reference) => reference.path === chip.reference.path &&
              (!reference.token || ownerText.includes(reference.token))) ? [index] : []);
          if (files.length && !eligibleIndices.length) return;
          const eligibleChips = eligibleIndices.map((index) => immediateChips[index]);
          if (eligibleIndices.length !== retainedIndices.length ||
              eligibleIndices.some((index, position) => index !== retainedIndices[position])) {
            retainedPayload = undefined;
            retainedIndices = eligibleIndices;
          }
          const payload = files.length
            ? retainedPayload ??= await Promise.all(eligibleIndices.map((index) => {
                let pending = filePayloads.get(index);
                if (!pending) {
                  pending = readComposerPasteFile(files[index]).catch((error) => {
                    filePayloads.delete(index);
                    throw error;
                  });
                  filePayloads.set(index, pending);
                }
                return pending;
              }))
            : (() => {
                const bytes = new TextEncoder().encode(text);
                return [
                  {
                    name: `pasted-text-${crypto.randomUUID().slice(0, 8)}.txt`,
                    mimeType: "text/plain",
                    recordHistory: true,
                    data: bytes.buffer.slice(
                      bytes.byteOffset,
                      bytes.byteOffset + bytes.byteLength,
                    ) as ArrayBuffer,
                  },
                ];
              })();
          if (!sessionId) {
            try {
              sessionId = (await (materialization ??= materializeDraftSession())) ?? "";
            } catch (error) {
              materialization = undefined;
              throw error;
            }
            if (!sessionId) materialization = undefined;
          }
          if (!sessionId) throw new Error("session unavailable");
          task.owner = sessionId;

          const result = await api.pasteFiles(sessionId, payload);
          const chips = result.files.map((file, index) => {
            const immediate = eligibleChips[index];
            // The editor sentinel and attachment must share one identity, including
            // large text pastes which have no optimistic file chip.
            const token = immediate?.token ?? nextChipToken();
            return {
              token,
              // Carry the optimistic chip's identity through the swap. The blob
              // preview is kept, so the thumbnail keeps rendering from memory; the
              // id keeps the image's React identity stable so the preview hook does
              // not treat this as a brand-new attachment and decode it again.
              reference: createFileReference(file.path, file.name, sessionId!, {
                ...(immediate ? { id: immediate.reference.id } : {}),
                kind: file.kind,
                mimeType: file.mimeType,
                ...(file.kind === "image" || file.mimeType?.startsWith("image/") ? {} : { token }),
                ...(immediate?.reference.previewUrl
                  ? { previewUrl: immediate.reference.previewUrl }
                  : {}),
              }),
            };
          });
          const inserted = chips.map((chip) => chip.reference.token ?? "").join("");
          const nextText =
            sourceValue.slice(0, selectionStart) +
            inserted +
            sourceValue.slice(selectionEnd);
          const nextReferences = [
            ...previousReferences.map((reference) =>
              createFileReference(reference.path, reference.name, sessionId!, reference),
            ),
            ...chips.map((chip) => chip.reference),
          ];
          const currentSessionId = useAppStore.getState().activeSessionId;
          // Navigation replaces the live editor. Complete only the paste owner's
          // cached draft in that case, never the newly selected session's input.
          const ownsEditor = mounted.current && currentSessionId === sessionId;
          const cached = ownsEditor ? undefined : readComposerDraft(sessionId);
          const liveEditor = ownsEditor ? draft.ref.current : null;
          const liveText = ownsEditor
            ? (liveEditor ? readEditorValue(liveEditor) : draft.valueRef.current)
            : cached?.text ?? immediateText;
          const ownerReferences = ownsEditor
            ? draft.fileReferencesRef.current.filter((reference) =>
                reference.sessionId === sessionId || (!sourceSessionId && reference.sessionId === ""))
            : cached?.fileReferences.map((reference) =>
                createFileReference(reference.path, reference.name, sessionId!, reference))
              ?? [];
          if (files.length && !ownerReferences.some((reference) => immediateChips.some((chip) => chip.reference.path === reference.path))) return;
          // Detached images have no inline token. Their internal sequence can coincide
          // with a restored file chip, so match them only by pending path.
          const byToken = new Map(chips.filter((chip) => chip.reference.token).map((chip) => [chip.token, chip.reference]));
          const byPendingPath = new Map(
            eligibleChips.map((chip, index) => [chip.reference.path, chips[index]?.reference]),
          );
          const liveReferences = ownerReferences.map((reference) => {
            const replacement = byToken.get(reference.token ?? "") ?? byPendingPath.get(reference.path);
            return replacement ? { ...replacement, id: reference.id, previewUrl: reference.previewUrl } : reference;
          });
          const persistedText = files.length ? liveText : nextText;
          const persistedReferences = files.length ? liveReferences : nextReferences;
          writeComposerDraft(sessionId, {
            text: persistedText,
            fileReferences: persistedReferences.map(toDraftReference),
          });
          if (ownsEditor) {
            if (files.length) {
              // The editor already contains the live draft. Only replace the
              // pending attachment metadata here; repainting contenteditable
              // would cancel an IME composition that started while the image
              // was being persisted or decoded for its thumbnail.
              draft.replaceFileReferences(persistedReferences);
            } else {
              draft.applyEditorDraft(persistedText, persistedReferences, selectionStart + inserted.length);
            }
          } else if (sourceDraftKey === HOME_DRAFT_KEY) {
            deleteComposerDraft(HOME_DRAFT_KEY);
          }
          // A successful file paste is already visible in the composer. Do not
          // update the global ToastHost here: its React update can make
          // Chromium/contenteditable briefly yield and interrupt the next
          // keystroke or IME composition. Error notices still use the normal
          // path below; large text pastes keep their success notice.
          if (!files.length) {
            window.setTimeout(() => {
              showToast(
                t,
                "chat.largeTextPasted",
                { name: result.files[0]?.name ?? "pasted-text" },
                "success",
              );
            }, 0);
          }
          for (const chip of immediateChips) tasks.current.delete(chip.reference.path);
        } catch (error) {
          // Keep failed optimistic attachments visible and removable. Dropping
          // them would let a waiting submit silently send text without its image.
          task.status = "failed";
          if (mounted.current) refreshRecovery((value) => value + 1);
          showErrorToast(t, error);
        } finally {
          finishPasteAsync();
        }
      };
      task.run = run;
      for (const chip of immediateChips) tasks.current.set(chip.reference.path, task);
      // The optimistic draft ref is current before React commits the inline tokens.
      // Retries omit this snapshot so deleted placeholders still stay deleted.
      await run(draft.valueRef.current);
      return;
    }

    // Small text paste is kept plain so rich HTML never enters the draft.
    event.preventDefault();
    if (!text) return;
    void api.recordClipboardPaste(text).catch(() => undefined);
    if (!insertClipboardText(editor, text)) {
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      range.deleteContents();
      range.insertNode(
        document.createTextNode(normalizeClipboardLineEndings(text)),
      );
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
      draft.commitEditorDom?.();
    }
  };

  const attachDroppedItems = async (items: ComposerDropItem[]) => {
    if (isInputBlocked || items.length === 0) return;
    const editor = draft.ref.current;
    const sourceValue = editor ? readEditorValue(editor) : draft.valueRef.current;
    const { start: selectionStart, end: selectionEnd } = editor
      ? editorSelectionRange(editor)
      : { start: sourceValue.length, end: sourceValue.length };
    const sourceSessionId = activeSessionId;
    const sourceDraftKey = draftKey;
    const previousReferences = snapshotReferences(sourceSessionId ?? "");
    const fileItems = items.filter((item) => !item.isDirectory);
    beginPasteWait();
    setPasting(true);
    setPasteBlocksInput(true);
    try {
      let sessionId = sourceSessionId;
      if (fileItems.length && !sessionId) sessionId = (await materializeDraftSession()) ?? "";
      if (fileItems.length && !sessionId) throw new Error("session unavailable");

      const pasted = fileItems.length
        ? await api
            .pasteFiles(
              sessionId!,
              await Promise.all(
                fileItems.map(({ file }) => readComposerPasteFile(file)),
              ),
            )
            .then((result) => result.files)
        : [];
      const chips = pasted.map((file) => {
        const token = nextChipToken();
        return {
          token,
          reference: createFileReference(file.path, file.name, sessionId ?? "", {
            kind: file.kind,
            mimeType: file.mimeType,
            token,
          }),
        };
      });
      let fileIndex = 0;
      const inserted = items
        .map((item) => {
          if (item.isDirectory) return item.path ? formatDroppedDirectoryPath(item.path) : "";
          const chip = chips[fileIndex];
          fileIndex += 1;
          return chip?.token ?? "";
        })
        .filter(Boolean)
        .join(" ");
      if (!inserted) return;

      const nextText =
        sourceValue.slice(0, selectionStart) +
        inserted +
        sourceValue.slice(selectionEnd);
      const ownerSessionId = sessionId ?? "";
      const nextReferences = [
        ...previousReferences.map((reference) =>
          createFileReference(reference.path, reference.name, ownerSessionId, reference),
        ),
        ...chips.map((chip) => chip.reference),
      ];
      const targetKey = sessionId || sourceDraftKey;
      writeComposerDraft(targetKey, {
        text: nextText,
        fileReferences: [
          ...previousReferences,
          ...chips.map((chip) => toDraftReference(chip.reference)),
        ],
      });
      const currentSessionId = useAppStore.getState().activeSessionId;
      if (currentSessionId === sessionId) {
        draft.applyEditorDraft(nextText, nextReferences, selectionStart + inserted.length);
      } else if (sourceDraftKey === HOME_DRAFT_KEY && sessionId) {
        deleteComposerDraft(HOME_DRAFT_KEY);
      }
      if (chips.length) showToast(t, "chat.filesAttached", { count: chips.length }, "success");
    } catch (error) {
      showErrorToast(t, error);
      } finally {
        finishPasteAsync();
      }
  };

  // Accept only a delivery addressed to this mounted main draft. A later edit or send wins.
  const browserTarget = useRef({ activeSessionId, draftKey, isInputBlocked });
  browserTarget.current = { activeSessionId, draftKey, isInputBlocked };
  const attachBrowserElement = async ({ sessionId }: BrowserElementAttachment, save: SaveBrowserElement) => {
    const editor = draft.ref.current;
    const state = useAppStore.getState();
    if (!editor || sessionId !== activeSessionId || state.activeSessionId !== sessionId) return false;
    if (isInputBlocked) {
      state.showToast(t("chat.browserElementUnavailable"), { variant: "error" });
      return false;
    }
    const projectPath = state.activeProjectPath;
    const original = readEditorValue(editor);
    const originalFiles = draft.fileReferencesRef.current;
    const isCurrent = () => {
      const target = browserTarget.current;
      const current = useAppStore.getState();
      return !target.isInputBlocked && target.activeSessionId === sessionId && target.draftKey === draftKey &&
        draft.ref.current === editor && current.activeSessionId === sessionId && current.activeProjectPath === projectPath &&
        draft.fileReferencesRef.current === originalFiles && readEditorValue(editor) === original;
    };
    try {
      const file = await save(browserElementFileName(t("chat.browserElementFileLabel"), new Date()));
      if (!file || !isCurrent()) return false;
      const caret = editorSelectionRange(editor).end;
      const token = nextChipToken();
      const references = [
        ...snapshotReferences(sessionId).map(item => createFileReference(item.path, item.name, sessionId, item)),
        createFileReference(file.path, file.name, sessionId, { ...file, token }),
      ];
      const value = original.slice(0, caret) + token + original.slice(caret);
      writeComposerDraft(draftKey, { text: value, fileReferences: references.map(toDraftReference) });
      draft.applyEditorDraft(value, references, caret + token.length);
      editor.focus();
      return true;
    } catch (error) {
      if (isCurrent()) showErrorToast(t, error);
      return false;
    }
  };
  const browserElementInput = useRef(attachBrowserElement);
  browserElementInput.current = attachBrowserElement;
  useEffect(() => onComposerBrowserElement((attachment, save) => browserElementInput.current(attachment, save)), []);

  const onComposerDragEnter = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropTargetActive(true);
  };

  const onComposerDragOver = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onComposerDragLeave = (event: ReactDragEvent<HTMLDivElement>) => {
    const relatedTarget = event.relatedTarget;
    if (relatedTarget instanceof Node && event.currentTarget.contains(relatedTarget)) return;
    setDropTargetActive(false);
  };

  const openDroppedFolderAsProject = async () => {
    const directories = droppedDirectories;
    setDroppedDirectories([]);
    try {
      for (const directory of directories) {
        if (directory.path) await useAppStore.getState().activateProject(directory.path);
      }
    } catch (error) {
      showErrorToast(t, error);
    }
  };

  const insertDroppedDirectoryPaths = () => {
    const directories = droppedDirectories;
    setDroppedDirectories([]);
    if (directories.length) void attachDroppedItems(directories);
  };

  const handleDroppedItems = (files: ComposerDropItem[], directories: ComposerDropItem[]) => {
    if (isInputBlocked) return;
    // A folder drop needs an explicit choice: open as project or reference it.
    if (directories.length) setDroppedDirectories(directories);
    if (files.length) void attachDroppedItems(files);
  };

  const onComposerDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!hasComposerFileDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropTargetActive(false);
    if (isInputBlocked) return;
    const items = composerDropItems(event.dataTransfer, api.getDroppedFilePath);
    const directories = items.filter((item) => item.isDirectory);
    const files = items.filter((item) => !item.isDirectory);
    handleDroppedItems(files, directories);
  };

  return {
    pasting,
    recovery: draft.fileReferencesRef.current
      .filter((reference) => reference.sessionId === (activeSessionId ?? "") && reference.path.startsWith("pending://"))
      .map((reference) => ({ path: reference.path, name: reference.name, status: tasks.current.get(reference.path)?.status ?? "unavailable" })),
    retryAttachment,
    removePendingAttachment,
    waitForPasting,
    pasteBlocksInput,
    dropTargetActive,
    setDropTargetActive,
    droppedDirectories,
    pickAndAttach,
    pasteClipboardFiles,
    attachDroppedItems,
    handleDroppedItems,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    openDroppedFolderAsProject,
    insertDroppedDirectoryPaths,
    dismissDroppedDirectories: () => setDroppedDirectories([]),
  };
}

function isClipboardImage(file: File): boolean {
  return /^image\//i.test(file.type) ||
    /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp|svg)$/i.test(file.name);
}

function toDraftReference(reference: ComposerFileReference): ComposerDraftSnapshot["fileReferences"][number] {
  return {
    path: reference.path,
    name: reference.name,
    kind: reference.kind,
    ...(reference.mimeType ? { mimeType: reference.mimeType } : {}),
    ...(reference.token ? { token: reference.token } : {}),
  };
}

function showToast(
  t: TFunction,
  key: string,
  options: Record<string, unknown>,
  variant: "success" | "info",
): void {
  useAppStore.getState().showToast(t(key, options), { variant });
}

function showErrorToast(t: TFunction, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  useAppStore.getState().showToast(
    message.includes("CLIPBOARD_IMAGE_EMPTY") ? t("chat.imagePreview.emptyPaste") : message,
    { variant: "error" },
  );
}
