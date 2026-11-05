import type { SidebarPersistenceState as SidebarPreferences, SidebarPreferencesLoad, SidebarPreferencesPatch } from "@asterdesk/shared";

type Transport = {
  load: (legacy: SidebarPreferences) => Promise<SidebarPreferencesLoad>;
  save: (patch: SidebarPreferencesPatch) => Promise<SidebarPreferences>;
};
export type SidebarPreferencesOutbox = { dataDirectory: string; patch: SidebarPreferencesPatch };
const recordFields = ["sessionMeta", "projectMeta"] as const;
const valueFields = ["projectSort", "sessionView", "openProjectPaths", "recentProjects"] as const;

function difference(before: SidebarPreferences, after: SidebarPreferences): SidebarPreferencesPatch {
  const patch: SidebarPreferencesPatch = {};
  for (const key of recordFields) {
    const changes: NonNullable<SidebarPreferencesPatch[typeof key]> = {};
    for (const id of new Set([...Object.keys(before[key]), ...Object.keys(after[key])])) {
      if (JSON.stringify(before[key][id]) !== JSON.stringify(after[key][id])) changes[id] = after[key][id] ?? null;
    }
    if (Object.keys(changes).length) patch[key] = changes;
  }
  for (const key of valueFields) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) Object.assign(patch, { [key]: after[key] });
  }
  return patch;
}

function combine(first: SidebarPreferencesPatch, second: SidebarPreferencesPatch): SidebarPreferencesPatch {
  const result = { ...first, ...second };
  for (const key of recordFields) {
    if (first[key] || second[key]) result[key] = { ...first[key], ...second[key] };
  }
  return result;
}

function apply(preferences: SidebarPreferences, patch: SidebarPreferencesPatch): SidebarPreferences {
  const result = structuredClone(preferences);
  for (const key of recordFields) {
    for (const [id, meta] of Object.entries(patch[key] ?? {})) {
      if (meta === null) delete result[key][id];
      else result[key][id] = meta;
    }
  }
  for (const key of valueFields) {
    if (patch[key] !== undefined) Object.assign(result, { [key]: patch[key] });
  }
  return result;
}

/** Serial writes, with a profile-scoped outbox for interrupted saves. */
export function createSidebarPreferencesSync(options: {
  legacy: SidebarPreferences;
  transport: Transport;
  readOutbox: () => SidebarPreferencesOutbox | undefined;
  writeOutbox: (value: SidebarPreferencesOutbox | undefined) => void;
  onError: (error: unknown) => void;
}) {
  let observed = structuredClone(options.legacy);
  let dataDirectory: string | undefined;
  let pending: SidebarPreferencesPatch = {};
  let inFlight: SidebarPreferencesPatch = {};
  let initialized: Promise<SidebarPreferences> | undefined;
  let saving: Promise<void> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  function persistOutbox() {
    if (dataDirectory === undefined) return;
    const patch = combine(inFlight, pending);
    options.writeOutbox(Object.keys(patch).length ? { dataDirectory, patch } : undefined);
  }

  function flush(): Promise<void> {
    if (saving) return saving;
    if (dataDirectory === undefined || !Object.keys(pending).length) return Promise.resolve();
    if (retry) clearTimeout(retry);
    retry = undefined;
    saving = (async () => {
      while (Object.keys(pending).length) {
        inFlight = pending;
        pending = {};
        try {
          await options.transport.save(inFlight);
          inFlight = {};
          persistOutbox();
        } catch (error) {
          pending = combine(inFlight, pending);
          inFlight = {};
          persistOutbox();
          options.onError(error);
          retry = setTimeout(() => { void flush(); }, 3000);
          break;
        }
      }
    })().finally(() => {
      saving = undefined;
      if (!retry && Object.keys(pending).length) void flush();
    });
    return saving;
  }

  function initialize(): Promise<SidebarPreferences> {
    initialized ??= options.transport.load(options.legacy).then((loaded) => {
      const outbox = options.readOutbox();
      if (outbox?.dataDirectory === loaded.dataDirectory) pending = combine(outbox.patch, pending);
      dataDirectory = loaded.dataDirectory;
      observed = apply(loaded.preferences, pending);
      persistOutbox();
      void flush();
      return observed;
    }).catch((error) => {
      initialized = undefined;
      throw error;
    });
    return initialized.then(() => structuredClone(observed));
  }

  function save(value: SidebarPreferences) {
    pending = combine(pending, difference(observed, value));
    observed = structuredClone(value);
    persistOutbox();
    void flush();
  }

  return {
    initialize,
    save,
    saveSidebar(value: Omit<SidebarPreferences, "recentProjects">) {
      save({ ...observed, ...value });
    },
    saveRecentProjects(recentProjects: SidebarPreferences["recentProjects"]) {
      save({ ...observed, recentProjects });
    },
    flush,
    dispose() { if (retry) clearTimeout(retry); },
  };
}
