import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isThemeColorScheme, type LauncherAppEntry, type PluginSummary } from "@asterdesk/shared";
import { api } from "../lib/api";
import { searchLauncherItems, type LauncherItem } from "../lib/launcher-items";
import {
  launcherRecentKeys,
  loadLauncherPreferences,
  rememberLauncherItem,
  toggleLauncherPin,
} from "../lib/launcher-preferences";
import { IconArrowUpRight, IconPin, IconPlug, IconSearch } from "./icons";

function monogram(name: string): string {
  return Array.from(name.trim())[0]?.toLocaleUpperCase() ?? "P";
}

export function PluginLauncher() {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [plugins, setPlugins] = useState<PluginSummary[]>([]);
  const [apps, setApps] = useState<LauncherAppEntry[]>([]);
  const [highlighted, setHighlighted] = useState(0);
  const [loading, setLoading] = useState(true);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preferences, setPreferences] = useState(loadLauncherPreferences);
  const [recentKeys, setRecentKeys] = useState(() => launcherRecentKeys(preferences));
  const loadPromiseRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(false);
  const generationRef = useRef(0);
  const openingRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    let mediaQuery: MediaQueryList | undefined;
    let onSystemThemeChange: (() => void) | undefined;
    const applyTheme = (preference: string) => {
      if (disposed) return;
      document.documentElement.dataset.theme = isThemeColorScheme(preference)
        ? preference
        : window.matchMedia("(prefers-color-scheme: light)").matches
          ? "light"
          : "dark";
    };

    void api
      .getSettings()
      .then((settings) => {
        if (disposed) return;
        applyTheme(settings.theme);
        if (isThemeColorScheme(settings.theme)) return;
        mediaQuery = window.matchMedia("(prefers-color-scheme: light)");
        onSystemThemeChange = () => applyTheme(settings.theme);
        mediaQuery.addEventListener("change", onSystemThemeChange);
      })
      .catch(() => applyTheme("system"));

    return () => {
      disposed = true;
      if (mediaQuery && onSystemThemeChange) {
        mediaQuery.removeEventListener("change", onSystemThemeChange);
      }
    };
  }, []);

  const results = useMemo(
    () => searchLauncherItems(plugins, apps, query, recentKeys, preferences.pinnedKeys).slice(0, 7),
    [plugins, apps, query, recentKeys, preferences.pinnedKeys],
  );

  const load = useCallback(async () => {
    if (loadPromiseRef.current) {
      await loadPromiseRef.current;
      return;
    }
    setLoading(true);
    setError(null);
    const request = (async () => {
      const failures: string[] = [];
      const reportFailure = (loadError: unknown) => {
        if (!mountedRef.current) return;
        failures.push(loadError instanceof Error ? loadError.message : String(loadError));
        setError(failures.join(" · "));
      };
      try {
        // A cold app scan may extract many icons. Existing plugin panels must
        // become usable as soon as their own catalog answers.
        await Promise.all([
          api.listPlugins().then((result) => {
            if (mountedRef.current) setPlugins(result.plugins);
          }).catch(reportFailure),
          api.listLauncherApps().then((result) => {
            if (mountedRef.current) setApps(result.apps);
          }).catch(reportFailure),
        ]);
      } catch (loadError) {
        reportFailure(loadError);
      } finally {
        if (mountedRef.current) setLoading(false);
      }
    })();
    loadPromiseRef.current = request;
    try {
      await request;
    } finally {
      if (loadPromiseRef.current === request) loadPromiseRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    const generation = ++generationRef.current;
    setQuery("");
    setHighlighted(0);
    setOpeningId(openingRef.current);
    setError(null);
    const nextPreferences = loadLauncherPreferences();
    setPreferences(nextPreferences);
    setRecentKeys(launcherRecentKeys(nextPreferences));
    // Warm-up may run before the host is ready, so retry the persisted theme
    // when the launcher is actually shown instead of keeping the fallback.
    void api
      .getSettings()
      .then((settings) => {
        if (!mountedRef.current || generationRef.current !== generation) return;
        document.documentElement.dataset.theme = isThemeColorScheme(settings.theme)
          ? settings.theme
          : window.matchMedia("(prefers-color-scheme: light)").matches
            ? "light"
            : "dark";
      })
      .catch(() => undefined);
    inputRef.current?.focus();
    void load();
  }, [load]);

  useEffect(() => {
    reset();
    return api.onPluginLauncherShown(reset);
  }, [reset]);

  useEffect(() => {
    setHighlighted(0);
  }, [query]);

  useEffect(() => {
    if (highlighted < results.length) return;
    setHighlighted(Math.max(0, results.length - 1));
  }, [highlighted, results.length]);

  const openItem = async (item: LauncherItem | undefined) => {
    if (!item || openingRef.current) return;
    const generation = generationRef.current;
    openingRef.current = item.key;
    setOpeningId(item.key);
    setError(null);
    try {
      if (item.kind === "plugin") {
        const plugin = item.plugin;
        await api.openPluginPanel(item.trigger
          ? { pluginId: plugin.id, ...item.trigger }
          : plugin.id);
      } else {
        await api.openLauncherApp(item.app.id);
      }
      const nextPreferences = rememberLauncherItem(item, preferences);
      if (!mountedRef.current) return;
      setPreferences(nextPreferences);
      setRecentKeys(launcherRecentKeys(nextPreferences));
      if (generationRef.current !== generation) return;
      await api.dismissPluginLauncher();
    } catch (openError) {
      if (!mountedRef.current || generationRef.current !== generation) return;
      setError(openError instanceof Error ? openError.message : String(openError));
    } finally {
      openingRef.current = null;
      if (mountedRef.current) setOpeningId(null);
    }
  };

  const togglePin = (key: string) => {
    setPreferences(toggleLauncherPin(key, preferences));
    inputRef.current?.focus();
  };

  const emptyText = loading
    ? t("pluginLauncher.loading")
    : query.trim()
      ? t("pluginLauncher.noResults")
      : t("pluginLauncher.empty");

  return (
    <main className="plugin-launcher" aria-label={t("pluginLauncher.title")}>
      <section className="plugin-launcher-surface">
        <div className="plugin-launcher-search-row">
          <IconSearch size={18} aria-hidden />
          <input
            ref={inputRef}
            className="plugin-launcher-input"
            value={query}
            placeholder={t("pluginLauncher.placeholder")}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            role="combobox"
            aria-haspopup="grid"
            aria-expanded={results.length > 0}
            aria-controls="plugin-launcher-results"
            aria-activedescendant={
              results[highlighted]
                ? `plugin-launcher-option-${results[highlighted].key}`
                : undefined
            }
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                void api.dismissPluginLauncher();
                return;
              }
              if (!results.length) return;
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                const delta = event.key === "ArrowDown" ? 1 : -1;
                setHighlighted(
                  (current) => (current + delta + results.length) % results.length,
                );
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                void openItem(results[highlighted]);
              }
            }}
          />
          <span className="plugin-launcher-shortcut" aria-hidden>
            {window.piDesktop?.platform === "darwin" ? "⌥ Space" : "Alt + Space"}
          </span>
        </div>

        <div
          id="plugin-launcher-results"
          className="plugin-launcher-results"
          role="grid"
          aria-label={t("pluginLauncher.title")}
        >
          {results.length ? (
            results.map((item, index) => (
              <div className="plugin-launcher-row" key={item.key} data-launcher-key={item.key} role="row">
                <div
                  id={`plugin-launcher-option-${item.key}`}
                  className="plugin-launcher-entry-cell"
                  role="gridcell"
                  aria-selected={highlighted === index}
                >
                  <button
                    type="button"
                    className={`plugin-launcher-option${
                      highlighted === index ? " active" : ""
                    }`}
                    disabled={openingId !== null}
                    onPointerMove={() => setHighlighted(index)}
                    onClick={() => void openItem(item)}
                  >
                    <span className="plugin-launcher-monogram" aria-hidden>
                      {item.kind === "app" && item.app.iconDataUrl
                        ? <img src={item.app.iconDataUrl} alt="" />
                        : monogram(item.name)}
                    </span>
                    <span className="plugin-launcher-option-copy">
                      <strong>{item.name}</strong>
                      <span>{item.kind === "plugin"
                        ? item.plugin.description || item.plugin.id
                        : [t("pluginLauncher.application"), item.app.executableName].filter(Boolean).join(" · ")}</span>
                    </span>
                    <IconArrowUpRight size={15} aria-hidden />
                  </button>
                </div>
                <div className="plugin-launcher-pin-cell" role="gridcell">
                  <button
                    type="button"
                    className={`plugin-launcher-pin${preferences.pinnedKeys.includes(item.key) ? " pinned" : ""}`}
                    aria-label={t(preferences.pinnedKeys.includes(item.key) ? "pluginLauncher.unpin" : "pluginLauncher.pin", { name: item.name })}
                    title={t(preferences.pinnedKeys.includes(item.key) ? "pluginLauncher.unpin" : "pluginLauncher.pin", { name: item.name })}
                    aria-pressed={preferences.pinnedKeys.includes(item.key)}
                    disabled={openingId !== null}
                    onClick={() => togglePin(item.key)}
                  >
                    <IconPin size={14} aria-hidden />
                  </button>
                </div>
              </div>
            ))
          ) : (
            <div className="plugin-launcher-empty" role="status">
              <IconPlug size={20} aria-hidden />
              <span>{emptyText}</span>
            </div>
          )}
        </div>

        <footer className="plugin-launcher-footer">
          <span>{t("pluginLauncher.navigateHint")}</span>
          <span>{t("pluginLauncher.openHint")}</span>
          <span>{t("pluginLauncher.dismissHint")}</span>
          {error ? <strong role="alert">{error}</strong> : null}
        </footer>
      </section>
    </main>
  );
}
