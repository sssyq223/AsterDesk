import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { IconArrowDown, IconArrowUp } from "../../../components/icons";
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
import { composerSuggestionKeyAction } from "./plugins/suggestion-keys";
import { useComposerSuggestion, type SuggestionSource } from "./hooks/useComposerSuggestion";
import { ComposerImagePreview } from "./ComposerImagePreview";
import type { ComposerImagePreviewController } from "./hooks/useComposerImagePreview";

type AutocompleteController = ReturnType<typeof useComposerAutocomplete>;

export type ComposerInputProps = {
  suggestionSource?: SuggestionSource;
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
  suggestionSource,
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
  const { t } = useTranslation();
  const suggestion = useComposerSuggestion(suggestionSource, inputBlocked, pasting);
  const previousValue = useRef(value);
  const inputHandler = useRef(onInput);
  useLayoutEffect(() => {
    previousValue.current = value;
    inputHandler.current = onInput;
  }, [value, onInput]);
  const cycle = (delta: -1 | 1) => {
    if (suggestion?.cycle(delta)) inputRef.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    const editor = inputRef.current;
    return editor ? installComposerDeletionGuard(editor, () => previousValue.current, () => {
      inputHandler.current(readEditorValue(editor), editorSelectionRange(editor).start);
    }) : undefined;
  }, [inputRef, suggestionSource?.draft.draftKey]);
  return (
    <div className="composer-input-wrap">
      {imagePreview ? <ComposerImagePreview controller={imagePreview} /> : null}
      <div className={`composer-input-stage${suggestion && !value ? " has-suggestion" : ""}`}>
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
            // A completion list owns `Tab` and the first `Escape`; the plugin
            // suggestion only acts once neither claims the key.
            if ((event.key === "Tab" || event.key === "Escape" ||
                event.key === "ArrowUp" || event.key === "ArrowDown") && suggestion) {
              const action = composerSuggestionKeyAction(event, {
                suggestion: true,
                candidateCount: suggestion.count,
                completionItems: composerAc.hasItems,
                completionOpen: composerAc.open,
              });
              if (!action) return;
              event.preventDefault();
              event.stopPropagation();
              if (action === "accept") suggestion.accept();
              else if (action === "dismiss") suggestion.dismiss();
              else cycle(action === "previous" ? -1 : 1);
              return;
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
          suggestion ? (
            <span
              key={`suggestion-${suggestion.text}`}
              className="composer-placeholder composer-placeholder-suggestion"
              aria-hidden="true"
            >
              <span className="composer-suggestion-text">{suggestion.text}</span>
            </span>
          ) : (
            <span
              key={placeholderKey}
              className="composer-placeholder"
              aria-hidden="true"
            >
              {placeholderText}
            </span>
          )
        ) : null}
        <span className="composer-suggestion-announcement" role="status" aria-live="polite">
          {suggestion ? [suggestion.text, suggestion.hint].join(" ") : null}
        </span>
      </div>
      {suggestion && suggestion.count > 1 && !value && (
        <div className="composer-suggestion-controls" onMouseDown={event => event.preventDefault()}>
          <button type="button" aria-keyshortcuts="ArrowUp" aria-label={t("askTool.previousCandidate")}
            onClick={() => cycle(-1)}>
            <IconArrowUp size={14} aria-hidden="true" />
          </button>
          <span aria-hidden="true">{suggestion.index + 1}/{suggestion.count}</span>
          <button type="button" aria-keyshortcuts="ArrowDown" aria-label={t("askTool.nextCandidate")}
            onClick={() => cycle(1)}>
            <IconArrowDown size={14} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

export type ComposerInputStateSetters = {
  setComposing: Dispatch<SetStateAction<boolean>>;
  setInputFocused: Dispatch<SetStateAction<boolean>>;
};
