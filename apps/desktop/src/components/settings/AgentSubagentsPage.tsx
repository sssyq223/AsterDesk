import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppSettings, UserSubagentRecord } from "@asterdesk/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";
import { useHostCollection } from "../../hooks/use-host-collection";
import {
  AgentCapabilityPage,
  CapabilityButton,
  CapabilityCard,
  CapabilityCardGrid,
  CapabilityEmpty,
  CapabilityPanel,
  CapabilityRowMenu,
  CapabilityToggle,
  CapabilityToolbar,
  matchesCapabilitySearch,
  useArmedDelete,
  type CapabilityMenuItem,
} from "./AgentCapabilityLayout";
import {
  SubagentEditorSheet,
  draftFromDefinition,
  draftFromRecord,
  emptySubagentDraft,
  mergeSubagentToolGrant,
  subagentPresetCopyKey,
  type SubagentDraft,
} from "./SubagentEditorSheet";
import {
  EMPTY_SUBAGENT_PAGE,
  fetchSubagentPageData,
  type BuiltinSubagentRow,
} from "./subagent-settings";
import {
  IconBot,
  IconFolderOpen,
  IconPencil,
  IconPlus,
  IconTrash,
} from "../icons";
const GLOBAL_SUBAGENTS_PATH = "~/.agents/subagents";

type SubagentEditorState = {
  draft: SubagentDraft;
  editing: UserSubagentRecord | null;
  /** Selected template chip; set when Copy as mine pre-fills a builtin. */
  presetId?: string;
  /** A same-handle user document customizes this shipped definition. */
  builtinHandle?: string;
};

function builtinDisplayName(
  id: string,
  t: (key: string) => string,
): string {
  const key = subagentPresetCopyKey(id, "name");
  return key ? t(key) : id;
}

export function AgentSubagentsPage({ settings, saveSettings }: {
  settings: AppSettings | undefined;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
}) {
  const { t } = useTranslation();
  const showToast = useAppStore((state) => state.showToast);
  const {
    data: { owned, builtins },
    setData: setSubagents,
    loading,
    refreshing,
    reload: load,
  } = useHostCollection(fetchSubagentPageData, EMPTY_SUBAGENT_PAGE, (error) =>
    showToast(error instanceof Error ? error.message : String(error), { variant: "error" }),
  );
  const [search, setSearch] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [editor, setEditor] = useState<SubagentEditorState | null>(null);
  const [saving, setSaving] = useState(false);
  const { armed, setArmed } = useArmedDelete();
  const editorBusy = useRef(false);
  const saveBusy = useRef(false);
  const [pendingAllowSubagents, setPendingAllowSubagents] = useState<boolean | null>(null);
  const toggleAllBusy = useRef(false);
  const allowSubagents = pendingAllowSubagents ?? settings?.allowSubagents ?? true;

  const toggleAll = async () => {
    if (!settings || toggleAllBusy.current) return;
    toggleAllBusy.current = true;
    const next = !(settings.allowSubagents ?? true);
    setPendingAllowSubagents(next);
    try {
      await saveSettings({ allowSubagents: next });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      // The saved settings remain authoritative, including after a failed write.
      setPendingAllowSubagents(null);
      toggleAllBusy.current = false;
    }
  };

  /**
   * The switch flips locally first and only reverts if the host refuses, so one
   * row's request never blanks the list or freezes the others.
   */
  const toggle = async (subagent: UserSubagentRecord) => {
    if (busyId === subagent.id) return;
    const next = !subagent.enabled;
    setBusyId(subagent.id);
    setSubagents((current) => ({
      ...current,
      owned: current.owned.map((row) =>
        row.id === subagent.id ? { ...row, enabled: next } : row,
      ),
    }));
    try {
      await api.setUserSubagentEnabled(subagent.id, next);
      showToast(
        t(next ? "settings.capabilityEnabled" : "settings.capabilityDisabled", {
          name: subagent.name || subagent.id,
        }),
        { variant: "success" },
      );
    } catch (error) {
      setSubagents((current) => ({
        ...current,
        owned: current.owned.map((row) =>
          row.id === subagent.id ? { ...row, enabled: subagent.enabled } : row,
        ),
      }));
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setBusyId(null);
    }
  };

  /**
   * A builtin has no document to switch, so its handle is stored in app-local
   * state instead — but it is the same switch: flip locally first, call the
   * host, and revert the row only if the host refuses.
   */
  const toggleBuiltin = async (builtin: BuiltinSubagentRow) => {
    const handle = builtin.name;
    if (busyId === `builtin:${handle}`) return;
    const next = !builtin.enabled;
    setBusyId(`builtin:${handle}`);
    setSubagents((current) => ({
      ...current,
      builtins: current.builtins.map((row) =>
        row.name === handle ? { ...row, enabled: next } : row,
      ),
    }));
    try {
      await api.setBuiltinSubagentEnabled(handle, next);
      showToast(
        t(next ? "settings.capabilityEnabled" : "settings.capabilityDisabled", {
          name: builtinDisplayName(handle, t),
        }),
        { variant: "success" },
      );
    } catch (error) {
      setSubagents((current) => ({
        ...current,
        builtins: current.builtins.map((row) =>
          row.name === handle ? { ...row, enabled: builtin.enabled } : row,
        ),
      }));
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setBusyId(null);
    }
  };

  const openEdit = async (subagent: UserSubagentRecord) => {
    if (editorBusy.current || saveBusy.current) return;
    editorBusy.current = true;
    setBusyId(subagent.id);
    try {
      const result = await api.readUserSubagent(subagent.id);
      setEditor({
        draft: draftFromRecord(result.subagent ?? subagent, result.body ?? ""),
        editing: result.subagent ?? subagent,
        builtinHandle: subagentPresetCopyKey(subagent.id, "name") ? subagent.id : undefined,
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      editorBusy.current = false;
      setBusyId(null);
    }
  };

  const configureBuiltin = (definition: BuiltinSubagentRow) => {
    if (editorBusy.current || saveBusy.current) return;
    const existing = owned.find((row) => row.id === definition.name);
    if (existing) {
      void openEdit(existing);
      return;
    }
    setEditor({
      draft: {
        ...draftFromDefinition(definition),
        id: definition.name,
        name: definition.name,
        enabled: definition.enabled,
      },
      editing: null,
      builtinHandle: definition.name,
    });
  };

  const save = async () => {
    if (!editor || saveBusy.current) return;
    const { draft, editing, builtinHandle } = editor;
    const payload = {
      name: builtinHandle ?? draft.name.trim(),
      description: draft.description.trim(),
      body: draft.body,
      tools: mergeSubagentToolGrant(draft.inheritTools, draft.tools),
      // An empty string clears a pinned model; omitting it would keep the old one.
      model: draft.model.trim(),
      fallbackModels: draft.fallbackModels.map((pin) => pin.trim()),
      thinkingLevel: draft.thinkingLevel,
      behaviorMode: (draft.behaviorMode === "inherit" ? "" : draft.behaviorMode) as "" | "safe" | "fast",
      // `0` clears the output cap, so the delegate follows the model again.
      maxTokens: draft.maxTokens,
      enabled: draft.enabled,
      scope: draft.scope,
    };
    saveBusy.current = true;
    setSaving(true);
    try {
      if (editing) await api.updateUserSubagent(editing.id, payload);
      else await api.createUserSubagent(payload);
      await load();
      showToast(
        t(editing || builtinHandle ? "settings.subagentSaved" : "settings.subagentCreated", {
          name: payload.name,
        }),
        { variant: "success" },
      );
      setEditor(null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      saveBusy.current = false;
      setSaving(false);
    }
  };

  const reveal = async (subagent: UserSubagentRecord) => {
    try {
      await api.revealSubagent({ id: subagent.id, path: subagent.path });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };

  const remove = async (subagent: UserSubagentRecord) => {
    setBusyId(subagent.id);
    try {
      await api.removeUserSubagent(subagent.id);
      await load();
      showToast(t("settings.capabilityDeleted", { name: subagent.name || subagent.id }), {
        variant: "success",
      });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      setBusyId(null);
      setArmed(null);
    }
  };

  const visibleOwned = useMemo(
    () =>
      owned.filter((subagent) =>
        matchesCapabilitySearch(search, subagent.name, subagent.id, subagent.description),
      ),
    [search, owned],
  );

  const visibleBuiltins = useMemo(
    () =>
      builtins.filter((definition) =>
        matchesCapabilitySearch(
          search,
          builtinDisplayName(definition.name, t),
          definition.name,
          definition.description,
        ),
      ),
    [builtins, search, t],
  );

  /**
   * Built-in and user-level subagents are two catalogs, not two sections of one
   * list. Switching them the way the plugins page switches installed and market
   * keeps a single grid on screen instead of one long page.
   */
  const [level, setLevel] = useState<"builtin" | "global">("builtin");

  const openCreate = () => setEditor({ draft: emptySubagentDraft(), editing: null });
  const searching = Boolean(search.trim());
  const noMatches = searching && visibleOwned.length === 0 && visibleBuiltins.length === 0;

  const renderBuiltin = (definition: BuiltinSubagentRow) => {
    const handle = definition.name;
    const name = builtinDisplayName(handle, t);
    const busy = busyId === `builtin:${handle}`;
    return (
      <CapabilityCard
        key={`builtin:${handle}`}
        glyph={<IconBot size={16} />}
        name={name}
        off={!definition.enabled}
        command={t("extensions.subagents.handle", { name: handle })}
        badges={
          <span className="agent-capability-badge">{t("extensions.subagents.sourceBuiltin")}</span>
        }
        description={definition.description || t("settings.noCapabilityDescription")}
        onOpen={() => configureBuiltin(definition)}
        meta={
          definition.tools?.length ? (
            <>
              {definition.tools.map((tool) => (
                <code key={tool}>{tool}</code>
              ))}
            </>
          ) : undefined
        }
        corner={
          <CapabilityButton
            disabled={busy || busyId !== null}
            onClick={() => configureBuiltin(definition)}
          >
            <IconPencil size={14} />
            {t("extensions.subagents.edit")}
          </CapabilityButton>
        }
        toggle={
          <CapabilityToggle
            checked={definition.enabled}
            busy={busy}
            label={t("settings.toggleCapability", { name })}
            onChange={() => void toggleBuiltin(definition)}
          />
        }
      />
    );
  };

  const renderRow = (subagent: UserSubagentRecord) => {
    const name = subagent.name || subagent.id;
    const busy = busyId === subagent.id;
    const isArmed = armed === subagent.id;
    const items: CapabilityMenuItem[] = [
      {
        key: "reveal",
        label: t("extensions.subagents.reveal"),
        icon: <IconFolderOpen size={14} />,
        onSelect: () => {
          setMenuFor(null);
          void reveal(subagent);
        },
      },
      {
        key: "remove",
        label: isArmed
          ? t("settings.capabilityRemoveConfirm")
          : t("extensions.subagents.remove"),
        icon: <IconTrash size={14} />,
        danger: true,
        onSelect: () => {
          if (isArmed) {
            setMenuFor(null);
            void remove(subagent);
          } else {
            setArmed(subagent.id);
          }
        },
      },
    ];
    return (
      <CapabilityCard
        key={subagent.id}
        glyph={<IconBot size={16} />}
        name={name}
        off={!subagent.enabled}
        menuOpen={menuFor === subagent.id}
        description={subagent.description || t("settings.noCapabilityDescription")}
        onOpen={() => void openEdit(subagent)}
        meta={
          subagent.tools?.length ? (
            <>
              {subagent.tools.map((tool) => (
                <code key={tool}>{tool}</code>
              ))}
            </>
          ) : undefined
        }
        corner={
          <CapabilityButton
            disabled={busy || busyId !== null}
            onClick={() => void openEdit(subagent)}
          >
            <IconPencil size={14} />
            {t("extensions.subagents.edit")}
          </CapabilityButton>
        }
        actions={
          <>
            <CapabilityRowMenu
              label={t("extensions.subagents.rowActions", { name })}
              items={items}
              disabled={busy}
              open={menuFor === subagent.id}
              onOpenChange={(open) => {
                setMenuFor(open ? subagent.id : null);
                if (!open) setArmed(null);
              }}
            />
          </>
        }
        toggle={
          <CapabilityToggle
            checked={subagent.enabled}
            busy={busy}
            label={t("settings.toggleCapability", { name })}
            onChange={() => void toggle(subagent)}
          />
        }
      />
    );
  };

  const addButton = (
    <CapabilityButton variant="primary" onClick={openCreate}>
      <IconPlus size={14} />
      {t("extensions.subagents.add")}
    </CapabilityButton>
  );

  return (
    <AgentCapabilityPage
      className="agent-subagents-page"
      toolbar={
        <CapabilityToolbar
          search={search}
          onSearchChange={setSearch}
          searchPlaceholder={t("extensions.subagents.searchPlaceholder")}
          actions={
            <>
              <div className="agent-subagents-allow-control" title={t("settings.allowSubagentsDescription")}>
                <span>{t("settings.allowSubagents")}</span>
                <CapabilityToggle
                  checked={allowSubagents}
                  label={t("settings.allowSubagents")}
                  disabled={!settings}
                  busy={pendingAllowSubagents !== null}
                  onChange={() => void toggleAll()}
                />
              </div>
              {addButton}
            </>
          }
        />
      }
    >
      <CapabilityPanel
        loading={loading}
        refreshing={refreshing}
        loadingLabel={t("settings.loadingCapabilities")}
        bare
      >
        <div
          className="agent-capability-levels"
          role="tablist"
          aria-label={t("settings.globalLevel")}
        >
          <button
            type="button"
            role="tab"
            id="subagents-tab-builtin"
            aria-selected={level === "builtin"}
            aria-controls="subagents-panel-builtin"
            className={`agent-capability-level${level === "builtin" ? " active" : ""}`}
            onClick={() => setLevel("builtin")}
          >
            {t("extensions.subagents.sourceBuiltin")}
            <span className="agent-capability-level-count">{visibleBuiltins.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            id="subagents-tab-global"
            aria-selected={level === "global"}
            aria-controls="subagents-panel-global"
            className={`agent-capability-level${level === "global" ? " active" : ""}`}
            onClick={() => setLevel("global")}
          >
            {t("settings.globalLevel")}
            <span className="agent-capability-level-count">{visibleOwned.length}</span>
          </button>
        </div>

        {/* The path belongs to the catalog on screen. Built-ins ship inside the
            app, so only the user level has a directory to name. */}
        {level === "global" ? (
          <p className="agent-capability-level-path" title={GLOBAL_SUBAGENTS_PATH}>
            {GLOBAL_SUBAGENTS_PATH}
          </p>
        ) : null}

        {noMatches ? (
          <CapabilityEmpty
            message={t("settings.capabilityNoMatches")}
            icon={<IconBot size={18} />}
          />
        ) : level === "builtin" ? (
          <CapabilityCardGrid>{visibleBuiltins.map(renderBuiltin)}</CapabilityCardGrid>
        ) : visibleOwned.length > 0 ? (
          <CapabilityCardGrid>{visibleOwned.map(renderRow)}</CapabilityCardGrid>
        ) : null}
      </CapabilityPanel>

      {editor ? (
        <SubagentEditorSheet
          draft={editor.draft}
          setDraft={(draft) => setEditor((current) => (current ? { ...current, draft } : current))}
          editing={editor.editing}
          initialPresetId={editor.presetId}
          builtinHandle={editor.builtinHandle}
          saving={saving}
          onClose={() => {
            if (!saving) setEditor(null);
          }}
          onSave={() => void save()}
          onReveal={editor.editing ? () => void reveal(editor.editing!) : undefined}
        />
      ) : null}
    </AgentCapabilityPage>
  );
}
