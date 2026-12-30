import { useEffect, useRef, useState } from "react";
import type { ProviderPublic, SessionThinkingLevel } from "@asterdesk/shared";
import { sessionThinkingMenuLevels } from "@asterdesk/shared";
import { useAppStore } from "../stores/app-store";
import { composerModelMatchesQuery, composerModelsForProvider, composerProviderDisplayName, composerProviderSearchText } from "../lib/composer-models";
import { providerThinkingLevels } from "../lib/session-thinking";
import { thinkingLevelForProvider, thinkingProviderForModel, type ComposerMenuView } from "../features/chat/composer/model";
import { createLatestCommitQueue } from "../features/chat/composer/thinking-commit-queue";
import type { ComposerModelPickerProps } from "../features/chat/composer/ComposerModelPicker";

type Config = { providerId?: string; modelId?: string; thinkingLevel?: SessionThinkingLevel };
type Options = {
  provider?: ProviderPublic;
  modelId?: string;
  thinkingProvider?: ProviderPublic | null;
  thinkingLevel: SessionThinkingLevel;
  blocked: boolean;
  owned: () => boolean;
  configure: (config: Config) => Promise<void>;
  onError: (error: unknown) => void;
};

/** Child-only writes; the shared picker stays free of active-session effects. */
export function useSideAskModelMenu(options: Options): ComposerModelPickerProps["controller"] {
  const providers = useAppStore(s => s.providers);
  const catalogs = useAppStore(s => s.providerModels);
  const load = useAppStore(s => s.loadProviderModels);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<ComposerMenuView>("root");
  const [query, setQuery] = useState("");
  const [modelHighlight, setModelHighlight] = useState(-1);
  const [thinkingHighlight, setThinkingHighlight] = useState(-1);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const rootMenuRef = useRef<HTMLDivElement>(null);
  const modelSearchRef = useRef<HTMLInputElement>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const thinkingListRef = useRef<HTMLDivElement>(null);
  const current = useRef(options);
  current.current = options;
  const queue = useRef<ReturnType<typeof createLatestCommitQueue<SessionThinkingLevel>> | null>(null);
  if (!queue.current) queue.current = createLatestCommitQueue({
    send: async level => {
      const value = current.current;
      if (!value.owned() || value.blocked) return;
      await value.configure({ thinkingLevel: level });
    },
    onError: error => { if (current.current.owned()) current.current.onError(error); },
  });
  useEffect(() => () => queue.current?.invalidate(), []);
  useEffect(() => { if (options.blocked) setOpen(false); }, [options.blocked]);
  useEffect(() => { queue.current?.invalidate(); }, [options.provider?.id, options.modelId]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    for (const provider of providers) {
      if (provider.enabled && (provider.hasSecret || provider.authKind === "none")) {
        void load(provider.id).catch(error => { if (live && current.current.owned()) current.current.onError(error); });
      }
    }
    return () => { live = false; };
  }, [open, providers, load]);
  useEffect(() => {
    if (open && view === "model") modelSearchRef.current?.focus();
  }, [open, view]);
  useEffect(() => { if (!open) { setView("root"); setQuery(""); } }, [open]);
  const needle = query.trim().toLowerCase();
  const modelGroups = providers.filter(p => p.enabled && (p.hasSecret || p.authKind === "none")).map(provider => ({
    provider,
    providerDisplayName: composerProviderDisplayName(provider),
    providerSearchText: composerProviderSearchText(provider),
    models: composerModelsForProvider(provider, catalogs[provider.id]).filter(model =>
      !needle || composerModelMatchesQuery(model, composerProviderSearchText(provider), needle)),
    expanded: !!needle || expanded.has(provider.id),
  })).filter(group => group.models.length > 0);
  const flatModels = modelGroups.filter(group => group.expanded).flatMap(group => group.models.map(model => ({ provider: group.provider, model })));
  const thinkingMenuLevels = sessionThinkingMenuLevels(providerThinkingLevels(options.thinkingProvider));
  const showView = (next: ComposerMenuView) => { setView(next); setModelHighlight(-1); setThinkingHighlight(-1); };
  const selectModel = async (provider: ProviderPublic, modelId: string) => {
    if (!options.owned() || options.blocked) return;
    queue.current?.invalidate();
    await queue.current?.idle();
    if (!options.owned() || current.current.blocked) return;
    try {
      await options.configure({ providerId: provider.id, modelId,
        thinkingLevel: thinkingLevelForProvider(thinkingProviderForModel(provider, modelId, catalogs[provider.id]), options.thinkingLevel) });
      if (options.owned()) { setQuery(""); showView("root"); }
    } catch (error) { if (options.owned()) options.onError(error); }
  };
  const commitThinkingLevel = (level: SessionThinkingLevel) => {
    if (!options.owned() || options.blocked) return Promise.resolve(false);
    return queue.current?.commit(level) ?? Promise.resolve(false);
  };
  return {
    open, setOpen, view, query, setQuery, modelHighlight, setModelHighlight,
    thinkingHighlight, setThinkingHighlight, rootMenuRef, modelSearchRef, modelListRef, thinkingListRef,
    modelGroups, flatModels, thinkingMenuLevels, showView, selectModel, commitThinkingLevel,
    selectThinkingLevel: async level => { if (await commitThinkingLevel(level)) showView("root"); },
    controlsBlocked: options.blocked,
    toggleModelGroup: (id, force) => {
      if (needle) return;
      setExpanded(old => { const next = new Set(old); if (force ?? !next.has(id)) next.add(id); else next.delete(id); return next; });
    },
    onMenuKeyDown: event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") { event.preventDefault(); setOpen(false); }
      if (event.key === "ArrowLeft") { event.preventDefault(); showView("root"); }
      if (view !== "model") return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const buttons = Array.from(modelListRef.current?.querySelectorAll<HTMLButtonElement>("[data-model-group-toggle], [data-model-index]") ?? []);
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        buttons[(index + (event.key === "ArrowDown" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
      if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
        const entry = flatModels[modelHighlight < 0 ? 0 : modelHighlight];
        if (entry) { event.preventDefault(); void selectModel(entry.provider, entry.model.modelId); }
      }
    },
  };
}
