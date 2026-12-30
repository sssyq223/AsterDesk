import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../lib/api";
import { useReferencedImageDataUrl } from "../lib/use-referenced-image-data-url";
import { useAppStore } from "../stores/app-store";
import { MODE_CYCLE, MODE_LABEL_KEYS, type ComposerFileReference } from "../features/chat/composer/model";
import { ModeIcon } from "../features/chat/composer/ComposerModeIcon";
import { IconArrowUp, IconClose, IconFileText, IconPlus, IconStop } from "./icons";
import { SideAskModelControls } from "./SideAskModelControls";
import { SideAskContextUsage } from "./SideAskContextUsage";

type Props = {
  parentSessionId: string;
  messageId: string;
  childSessionId: string | null;
  selectedText?: string;
  loading: boolean;
  visible: boolean;
};

function ImagePreview({ file }: { file: ComposerFileReference }) {
  const image = useReferencedImageDataUrl(file.path, file.mimeType);
  return image ? <img src={image} alt={file.name} /> : <IconFileText size={14} />;
}

export function SideAskComposer(props: Props) {
  const [lifetime, setLifetime] = useState(0);
  const owner = useRef({});
  const token = owner.current;
  const tabPresent = useAppStore(state => state.workPanelTabs.some(tab => tab.id === "sideask"));
  useEffect(() => useAppStore.subscribe((state, previous) => {
    if (previous.workPanelTabs.some(tab => tab.id === "sideask") &&
        !state.workPanelTabs.some(tab => tab.id === "sideask")) {
      // A synchronous close/reopen must not revive an earlier async operation.
      owner.current = {};
      setLifetime(value => value + 1);
    }
  }), []);
  const ownsTab = () => token === owner.current &&
    useAppStore.getState().workPanelTabs.some(tab => tab.id === "sideask");
  // Hidden tabs keep drafts; a closed tab gets a new owner even if its ID is reused.
  return tabPresent ? <ChildComposer key={`${props.parentSessionId}:${props.messageId}:${lifetime}`}
    {...props} ownsTab={ownsTab} /> : null;
}

function ChildComposer({ parentSessionId, messageId, childSessionId, selectedText, loading, visible, ownsTab }: Props & { ownsTab: () => boolean }) {
  const { t } = useTranslation();
  const send = useAppStore(s => s.sideAskAssistantMessage);
  const configure = useAppStore(s => s.configureSideAsk);
  const abort = useAppStore(s => s.abortSession);
  const child = useAppStore(s => s.sessions.find(row => row.id === (childSessionId ?? parentSessionId)));
  const running = useAppStore(s => childSessionId ? !!(s.runningSessions[childSessionId] || s.agentStatuses[childSessionId]?.isRunning) : false);
  const [question, setQuestion] = useState("");
  const [files, setFiles] = useState<ComposerFileReference[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(false);
  const locked = useRef(false);
  const revision = useRef(0);
  const generation = useRef(0);
  const previousChild = useRef(childSessionId);
  const sameSource = () => {
    const state = useAppStore.getState();
    const target = state.sideAskPanelTarget;
    return mounted.current && ownsTab() && state.activeSessionId === parentSessionId &&
      target?.sessionId === parentSessionId && target.messageId === messageId;
  };
  const owned = (id = childSessionId) => sameSource() &&
    (useAppStore.getState().sideAskPanelTarget?.childId ?? null) === id;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  useEffect(() => {
    if (previousChild.current !== null && previousChild.current !== childSessionId) {
      generation.current += 1;
      revision.current += 1;
      locked.current = false;
      setQuestion(""); setFiles([]); setPending(false); setError(null);
    }
    previousChild.current = childSessionId;
  }, [childSessionId]);
  useEffect(() => { if (visible) input.current?.focus(); }, [visible]);
  const blocked = pending || loading || running;
  const report = (reason: unknown) => {
    if (sameSource()) setError(reason instanceof Error ? reason.message : String(reason));
  };
  const changeConfiguration = async (config: Parameters<typeof configure>[1]) => {
    if (locked.current || blocked || !owned()) return;
    const gen = generation.current;
    locked.current = true; setPending(true); setError(null);
    try { await configure(childSessionId ?? parentSessionId, config); }
    catch (reason) { if (gen === generation.current) report(reason); }
    finally { if (gen === generation.current) { locked.current = false; if (mounted.current) setPending(false); } }
  };
  const attach = async () => {
    if (locked.current || blocked || !owned()) return;
    const gen = generation.current;
    locked.current = true; setPending(true); setError(null);
    let targetId = childSessionId;
    try {
      const selection = await api.pickFiles();
      if (!owned() || selection.canceled || !selection.token || gen !== generation.current) return;
      if (!targetId) {
        await configure(parentSessionId);
        if (!sameSource() || gen !== generation.current) return;
        targetId = useAppStore.getState().sideAskPanelTarget?.childId ?? null;
      }
      if (!targetId || !owned(targetId)) return;
      const result = await api.importFiles(targetId, selection.token);
      if (!owned(targetId) || gen !== generation.current) return;
      const importedSessionId = targetId;
      const added = result.files.map(file => ({ ...file, sessionId: importedSessionId, id: crypto.randomUUID() }));
      revision.current += 1;
      setFiles(current => [...current, ...added]);
    } catch (reason) { if (gen === generation.current && owned(targetId)) report(reason); }
    finally { if (gen === generation.current) { locked.current = false; if (mounted.current) setPending(false); } }
  };
  const submit = async () => {
    if (!question.trim() || blocked || locked.current || !owned()) return;
    const sentRevision = revision.current;
    const gen = generation.current;
    const text = question;
    const options = files.length ? { attachments: files.map(file => ({
      path: file.path, name: file.name,
      kind: file.kind === "image" || file.mimeType?.startsWith("image/") ? "image" as const : "file" as const,
      mimeType: file.mimeType,
    })) } : undefined;
    locked.current = true; setPending(true); setError(null);
    try {
      const sent = await send(messageId, text, selectedText || undefined, undefined, options);
      if (!sameSource() || gen !== generation.current) return;
      if (!sent) { setError(t("chat.sideAskSendFailed")); return; }
      if (revision.current === sentRevision) { setQuestion(""); setFiles([]); }
    } catch (reason) { if (gen === generation.current) report(reason); }
    finally { if (gen === generation.current) { locked.current = false; if (mounted.current) setPending(false); } }
  };
  const placeholder = t(childSessionId ? "chat.sideAskFollowUpPlaceholder" : "chat.sideAskPlaceholder");
  return <>
    <div className="composer-shell sideask-panel-compose">
      {files.length > 0 && <div className="composer-file-references">
        {files.map(file => <div className="composer-file-reference" key={file.id}>
          {file.kind === "image" || file.mimeType?.startsWith("image/") ? <ImagePreview file={file} /> : <IconFileText size={14} />}
          <span title={file.path}>{file.name}</span>
          <button type="button" className="composer-file-reference-remove"
            aria-label={t("chat.removeFileReference", { name: file.name })}
            onClick={() => { revision.current += 1; setFiles(current => current.filter(row => row.id !== file.id)); }}>
            <IconClose size={12} />
          </button>
        </div>)}
      </div>}
      <div className="composer-input-wrap"><div className="composer-input-stage">
        <textarea ref={input} className="composer-textarea sideask-panel-input" value={question}
          placeholder={placeholder} aria-label={placeholder} rows={1}
          onChange={event => { revision.current += 1; setQuestion(event.target.value); }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault(); void submit();
            }
          }} />
      </div></div>
      <div className="composer-footer">
        <div className="composer-toolbar">
          <div className="composer-mode-switch" role="group" aria-label={t(MODE_LABEL_KEYS[child?.mode ?? "agent"])}>
            {MODE_CYCLE.map(mode => <button key={mode} type="button" className="composer-tool-btn composer-mode-btn"
              aria-label={t(MODE_LABEL_KEYS[mode])} title={t(MODE_LABEL_KEYS[mode])}
              aria-pressed={(child?.mode ?? "agent") === mode} disabled={blocked}
              onClick={() => { void changeConfiguration({ mode }); }}><ModeIcon mode={mode} /></button>)}
          </div>
          <SideAskModelControls ownsTab={ownsTab} key={childSessionId ?? "new"} sessionId={childSessionId}
            parentSessionId={parentSessionId} messageId={messageId} disabled={blocked || !visible}
            onConfigure={changeConfiguration} />
          {childSessionId && visible && <SideAskContextUsage sessionId={childSessionId} />}
          <button type="button" className="composer-tool-btn" title={t("chat.addFiles")}
            aria-label={t("chat.addFiles")} disabled={blocked}
            onClick={() => { void attach(); }}><IconPlus size={14} /></button>
        </div>
        <div className="composer-send-wrap">
          {running && childSessionId ? <button type="button" className="composer-send-btn composer-stop-btn"
            aria-label={t("chat.stopGenerating")} onClick={() => { void abort(childSessionId).catch(report); }}><IconStop size={14} /></button>
            : <button type="button" className="composer-send-btn" aria-label={t("chat.send")}
              disabled={blocked || !question.trim()} onClick={() => { void submit(); }}><IconArrowUp size={16} /></button>}
        </div>
      </div>
    </div>
    {error && <div className="sideask-panel-error" role="alert">{error}</div>}
  </>;
}
