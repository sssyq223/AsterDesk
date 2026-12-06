import { useLayoutEffect } from "react";
import { installComposerDeletionGuard } from "./native-deletion";
import type {
  ClipboardEvent,
  Dispatch,
  FormEvent,
  KeyboardEvent as ReactKeyboardEvent,
  RefObject,
  SetStateAction,
} from "react";
import type { useComposerAutocomplete } from "../../../hooks/use-composer-autocomplete";
import { editorSelectionRange, readEditorValue } from "./editor";
import { copySessionReferenceSelection } from "./session-reference-clipboard";
import { ComposerImagePreview } from "./ComposerImagePreview";
import type { ComposerImagePreviewController } from "./hooks/useComposerImagePreview";

type AutocompleteController = ReturnType<typeof useComposerAutocomplete>;

export type ComposerInputProps = {
  imagePreview?: ComposerImagePreviewController;
  inputRef: RefObject<HTMLDivElement | null>;
  value: string;
  placeholderText: string;
  placeholderKey: string;
  inputBlocked: boolean;
  pasting: boolean;
  enterToSend: boolean;
  runActive: boolean;
  composerAc: AutocompleteController;
  onPaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  onAcceptCompletion: (index: number) => void;
  /** `true` steers without releasing waits; `"yield"` also releases them. */
  onSubmit: (mode?: boolean | "immediate" | "yield") => void;
  onInsertNewline: () => void;
  onInput: (source: string, caret: number) => void;
  onCompositionStart: () => void;
  onCompositionEnd: (event: FormEvent<HTMLDivElement>) => void;
  onFocus: () => void;
  onBlur: () => void;
};

/** Rich contenteditable input; draft state and async operations stay outside. */
export function ComposerInput({
  imagePreview,
  inputRef,
  value,
  placeholderText,
  placeholderKey,
  inputBlocked,
  pasting,
  enterToSend,
  runActive,
  composerAc,
  onPaste,
  onAcceptCompletion,
  onSubmit,
  onInsertNewline,
  onInput,
  onCompositionStart,
  onCompositionEnd,
  onFocus,
  onBlur,
}: ComposerInputProps) {
  useLayoutEffect(() => {
    const editor = inputRef.current;
    return editor ? installComposerDeletionGuard(editor) : undefined;
  }, [inputRef]);
  return (
    <div className="composer-input-wrap">
      {imagePreview ? <ComposerImagePreview controller={imagePreview} /> : null}
      <div className="composer-input-stage">
        {/* React does not render children into this node; the editor module
          paints atomic attachment chips imperatively. */}
        <div
          ref={inputRef}
          className="composer-input"
          role="textbox"
          aria-multiline="true"
          aria-readonly={inputBlocked}
          aria-busy={pasting}
          aria-placeholder={placeholderText}
          contentEditable={!inputBlocked}
          suppressContentEditableWarning
          spellCheck={false}
          autoCorrect="off"
          autoCapitalize="off"
          translate="no"
          onPaste={onPaste}
          onCopy={(event) => {
            if (copySessionReferenceSelection(event.currentTarget, event.clipboardData, false, onInput)) event.preventDefault();
          }}
          onCut={(event) => {
            if (inputBlocked) { event.preventDefault(); return; }
            if (copySessionReferenceSelection(event.currentTarget, event.clipboardData, true, onInput)) event.preventDefault();
          }}
          onBeforeInput={(event) => {
            const native = event.nativeEvent as InputEvent;
            if (
              native.inputType === "insertParagraph" ||
              native.inputType === "insertLineBreak"
            ) {
              event.preventDefault();
              onInsertNewline();
            }
          }}
          onInput={(event) => {
            const element = event.currentTarget;
            const source = readEditorValue(element);
            const { start } = editorSelectionRange(element);
            onInput(source, start);
          }}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
            // IME confirmation must win over every submit shortcut.
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            // Explicit immediate intent wins over autocomplete, never over IME.
            if (event.key === "Enter" && !event.shiftKey && !event.altKey && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              event.stopPropagation();
              composerAc.close();
              onSubmit("immediate");
              return;
            }
            // Alt+Enter is the explicit yield: the running turn releases its
            // foreground tool waits and answers now, while the command itself
            // keeps running. Idle, it is an ordinary send. Ctrl+Enter stays the
            // ordinary steering shortcut and never releases a wait.
            if (event.key === "Enter" && event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
              event.preventDefault();
              composerAc.close();
              onSubmit(runActive ? "yield" : false);
              return;
            }
            if (composerAc.open && event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              composerAc.close();
              return;
            }
            if (composerAc.hasItems) {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const delta = event.key === "ArrowDown" ? 1 : -1;
                const count = composerAc.items.length;
                composerAc.setHighlight(
                  (composerAc.highlight + delta + count) % count,
                );
                return;
              }
              if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
                event.preventDefault();
                onAcceptCompletion(composerAc.highlight);
                return;
              }
            }
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              (enterToSend || event.metaKey || event.ctrlKey)
            ) {
              event.preventDefault();
              onSubmit();
            }
          }}
        />
        {value.length === 0 ? (
          <span
            key={placeholderKey}
            className="composer-placeholder"
            aria-hidden="true"
          >
            {placeholderText}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export type ComposerInputStateSetters = {
  setComposing: Dispatch<SetStateAction<boolean>>;
  setInputFocused: Dispatch<SetStateAction<boolean>>;
};
