import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import {
  IPC, isActiveInProject, restoreInlineComposerFileReferenceTokens, stripInlineComposerFileReferenceTokens,
  type PluginComposerTransformMeta, type PluginSummary, type SessionSummary,
} from "@asterdesk/shared";
import { IconPlug, IconUndo2 } from "../../../components/icons";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { TooltipButton } from "../../../components/ui";
import { invoke } from "../../../lib/api";
import { useAppStore } from "../../../stores/app-store";
import { selectContextCardSession } from "../context/context-card-session";
import type { ComposerDraftController } from "./hooks/useComposerDraft";

export type TransformSource = {
  draft: Pick<ComposerDraftController, "ref" | "referenceSessionId" | "value" | "valueRef" | "composing" |
    "readLiveDraft" | "fileReferences" | "fileReferencesRef" | "activeFileReferences" | "applyEditorDraft">;
  invalidateRef: RefObject<(() => void) | null>;
  invalidatePromptEnhancement(): void;
};

type Props = { source: TransformSource; blocked: boolean; text: string };
type Action = PluginComposerTransformMeta & { name: string };
type Snapshot = {
  action: Action;
  expected: string;
  references: ComposerDraftController["fileReferences"];
  original?: string;
};

function valid(text: string) {
  return typeof text === "string" && text.length <= 100_000 && !!text.trim();
}

export function HostComposerTransforms(props: Props) {
  const session = useAppStore(selectContextCardSession);
  const catalog = useAppStore(state => state.plugins);
  const workspace = useAppStore(state => state.workspace?.path);
  const project = session?.projectPath;
  const actions = useMemo(() => catalog.flatMap(plugin => {
    if (!plugin.composerTransforms?.length || plugin.status !== "ready" ||
      !isActiveInProject(plugin, project) || !isActiveInProject(plugin, workspace)) return [];
    return plugin.composerTransforms.filter(action => action.pluginId === plugin.id)
      .map(action => ({ ...action, name: plugin.name }));
  }), [catalog, project, workspace]);
  if (!actions.length || !session || session.capabilities?.canPrompt === false ||
    session.id !== props.source.draft.referenceSessionId || workspace?.startsWith("remote-project:")) return null;
  return <TransformMenu {...props} actions={actions} session={session} workspace={workspace} catalog={catalog}
    key={JSON.stringify([session.id, project, workspace, session.providerId, session.modelId])} />;
}

function TransformMenu({ source, blocked, text, session, workspace, actions, catalog }: Props & {
  session: SessionSummary; workspace?: string; actions: Action[]; catalog: readonly PluginSummary[];
}) {
  const { t } = useTranslation();
  const { draft, invalidateRef } = source;
  const [open, setOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  // Synchronous ownership matters: input → delete and two clicks can share a React commit.
  const owner = useRef<Snapshot | null>(null);
  const disabled = blocked || draft.composing || !valid(text);
  const { id: sessionId, projectPath, providerId, modelId } = session;
  const modelKey = providerId && modelId ? providerId + "/" + modelId : undefined;
  const publish = (next: Snapshot | null) => {
    owner.current = next;
    setSnapshot(next);
  };
  const inScope = () => {
    const state = useAppStore.getState();
    const active = selectContextCardSession(state);
    return state.plugins === catalog && state.workspace?.path === workspace && active?.id === sessionId &&
      active.projectPath === projectPath && active.capabilities?.canPrompt !== false &&
      active.providerId === providerId && active.modelId === modelId;
  };
  useLayoutEffect(() => {
    const invalidate = () => {
      if (owner.current) publish(null);
      setOpen(false);
    };
    // A replaced catalog can still contain the same visible entries.
    invalidate();
    invalidateRef.current = invalidate;
    // Catch even a session, model or plugin scope change that flips back before render.
    const unsubscribe = useAppStore.subscribe(() => {
      if (owner.current && !inScope()) invalidate();
    });
    return () => {
      unsubscribe();
      invalidateRef.current = null;
      owner.current = null;
    };
  }, [catalog, invalidateRef]);

  useLayoutEffect(() => {
    const current = owner.current;
    if (disabled || (current && (current.expected !== draft.value || current.references !== draft.fileReferences))) {
      invalidateRef.current?.();
    }
  }, [disabled, draft.value, draft.fileReferences, invalidateRef]);

  const matches = (entry: Snapshot) => !disabled && inScope() && draft.ref.current?.isContentEditable &&
    draft.valueRef.current === entry.expected && draft.fileReferencesRef.current === entry.references &&
    draft.readLiveDraft() === entry.expected;
  const write = (value: string) => {
    source.invalidatePromptEnhancement();
    draft.applyEditorDraft(value, draft.fileReferencesRef.current, value.length);
  };
  const run = async (action: Action) => {
    if (owner.current && owner.current.original === undefined) return;
    setOpen(false);
    const pending = { action, expected: draft.value, references: draft.fileReferences };
    if (!matches(pending)) return;
    publish(pending);
    const { pluginId, runtimeId, id } = action;
    let result: string;
    try {
      result = await invoke<string>(IPC.invoke.pluginComposerTransform, {
        pluginId, runtimeId, id, text, ...(modelKey ? { modelKey } : {}), sessionId,
      });
      if (!valid(result) || !stripInlineComposerFileReferenceTokens(result, draft.activeFileReferences).trim()) {
        throw new Error("Invalid composer transform result");
      }
    } catch {
      if (owner.current !== pending) return;
      publish(null);
      if (matches(pending)) useAppStore.getState().showToast(t("chat.transformFailed", { plugin: pluginId }), { variant: "error" });
      return;
    }
    if (owner.current !== pending) return;
    if (!matches(pending) || result === text) return publish(null);
    const expected = restoreInlineComposerFileReferenceTokens(pending.expected, result, draft.activeFileReferences);
    write(expected);
    publish({ action, expected, original: pending.expected, references: draft.fileReferencesRef.current });
  };
  const undo = () => {
    if (!snapshot || owner.current !== snapshot || snapshot.original === undefined) return;
    publish(null);
    if (matches(snapshot)) write(snapshot.original);
  };

  const busy = !!snapshot && snapshot.original === undefined;
  const label = busy ? t("chat.transformBusy", { plugin: snapshot.action.pluginId }) : t("chat.transformMenu");
  return <>
    <AnchoredMenu className="composer-transform-trigger" menuClassName="composer-model-menu composer-transform-menu"
      open={open} onClose={() => setOpen(false)} role="menu" label={label} side="top" align="end"
      trigger={ref => <TooltipButton ref={ref} type="button" className="icon-btn icon-btn-square"
        tooltip={label} aria-busy={busy} aria-expanded={open} aria-haspopup="menu" disabled={disabled || busy}
        onClick={() => setOpen(previous => !previous)}>
        {busy ? <span className="tool-spinner" aria-hidden /> : <IconPlug size={15} aria-hidden />}
      </TooltipButton>}>
      {actions.map(action => <button key={JSON.stringify([action.pluginId, action.runtimeId, action.id])}
        className="composer-plus-item" role="menuitem" type="button" disabled={disabled || busy}
        onClick={() => void run(action)}>
        <bdi>{action.title}</bdi>
        <small><bdi>{action.name}</bdi> · <bdi>{action.pluginId}</bdi></small>
      </button>)}
    </AnchoredMenu>
    {snapshot?.original !== undefined && <TooltipButton type="button" className="icon-btn icon-btn-square composer-transform-undo"
      tooltip={(snapshot.action.undoTitle || t("chat.transformUndo")) + " · " + snapshot.action.pluginId}
      disabled={disabled} onClick={undo}><IconUndo2 size={15} aria-hidden /></TooltipButton>}
  </>;
}
