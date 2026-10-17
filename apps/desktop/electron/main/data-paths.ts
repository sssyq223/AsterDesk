import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { APP_NAME } from "@asterdesk/shared";

/**
 * The two directories that define an installation, and the development split
 * between them.
 *
 * A packaged AsterDesk and a `pnpm dev` host used to share both: the
 * name-derived `userData` — where Electron keeps the single-instance lock,
 * renderer `localStorage`, and the plugin panel partitions — and
 * `~/.asterdesk`, where host-core keeps `pi.sqlite` beside the persistence
 * outbox and the log tree. Sharing them meant a shipped app that was already
 * running held the lock, so the development launch quit on arrival; a
 * development host that won the race instead put a second host-core over the
 * same single-writer database, which is the divergence D236 exists to
 * prevent. Neither is workable while someone debugs against the app they use.
 *
 * Only the development side moves, and only these two names differ. A shipped
 * installation keeps `AsterDesk` and `~/.asterdesk`, so no upgrade relocates
 * a user's database, secrets, plugins, or renderer-local state, and
 * `ASTERDESK_DATA_DIR` still overrides either profile outright.
 */

/** `userData` directory of a development installation, beside the shipped one. */
export const DEVELOPMENT_INSTALLATION_NAME = `${APP_NAME} Dev`;

/** Data directory of a shipped installation, below the user's home. */
export const INSTALLATION_DATA_DIR_NAME = ".asterdesk";

/** Data directory of a development installation, below the user's home. */
export const DEVELOPMENT_DATA_DIR_NAME = ".asterdesk-dev";
const DATA_DIR_OVERRIDE_FILE = "data-dir.json";

const LEGACY_INSTALLATION_NAME = "PI-Desktop";
const LEGACY_DEVELOPMENT_INSTALLATION_NAME = "PI-Desktop Dev";
const LEGACY_DATA_DIR_NAME = ".pi-desktop";
const LEGACY_DEVELOPMENT_DATA_DIR_NAME = ".pi-desktop-dev";

function isEmptyDirectory(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

function migrateIfTargetIsEmpty(source: string, target: string): void {
  if (!existsSync(source)) return;
  if (existsSync(target) && !isEmptyDirectory(target)) return;
  cpSync(source, target, { recursive: true, force: true });
}

export type DataDirInput = {
  /** `ASTERDESK_DATA_DIR`; an explicit directory wins over either profile. */
  override: string | undefined;
  /** True for a development build. */
  development: boolean;
  /** The user's home directory. */
  home: string;
};

/**
 * The data directory one installation owns.
 *
 * `ASTERDESK_DATA_DIR` stays the escape hatch it always was: an explicit
 * directory wins, which is how the E2E harnesses, the capture rig, and
 * side-by-side profiles keep choosing their own root. The result is absolute,
 * because it reaches host-core as a child-process environment variable from a
 * working directory that need not be this one, and because `homedir()` is the
 * only other input that could be relative. Without an override the profile
 * picks the name, and that name is the whole difference between the two
 * installations.
 */
export function resolveDataDir({
  override,
  development,
  home,
}: DataDirInput): string {
  const explicit = override?.trim();
  if (explicit) return resolve(explicit);
  return resolve(
    join(
      home,
      development ? DEVELOPMENT_DATA_DIR_NAME : INSTALLATION_DATA_DIR_NAME,
    ),
  );
}

/**
 * The data directory this process owns.
 *
 * Electron main passes its own verdict for `development`, because only it can
 * ask `app.isPackaged`, and it publishes the resolved directory back to
 * `ASTERDESK_DATA_DIR` at boot. That publication is what keeps the plugin
 * runtime — which resolves this root from the environment rather than taking
 * it as a parameter — on one directory instead of falling back to the shipped
 * default, which would strand a development host's plugin data inside the
 * packaged profile.
 */
export function desktopDataDir(
  development: boolean = process.env.ASTERDESK_DEV === "1",
  configuredOverride?: string,
): string {
  return resolveDataDir({
    override: process.env.ASTERDESK_DATA_DIR ?? configuredOverride,
    development,
    home: homedir(),
  });
}

/** Read the renderer-configurable data root before host-core is started. */
export function readConfiguredDataDir(userData: string): string | undefined {
  if (process.env.ASTERDESK_DATA_DIR?.trim()) return undefined;
  try {
    const value = JSON.parse(
      readFileSync(join(userData, DATA_DIR_OVERRIDE_FILE), "utf8"),
    );
    const path = typeof value?.path === "string" ? value.path.trim() : "";
    return path ? resolve(path) : undefined;
  } catch {
    return undefined;
  }
}

/** Persist the data root in Electron's profile, which remains discoverable
 * after switching away from the current host data directory. */
export function writeConfiguredDataDir(
  userData: string,
  path: string | null,
): void {
  const file = join(userData, DATA_DIR_OVERRIDE_FILE);
  if (!path) {
    try {
      writeFileSync(file, JSON.stringify({ path: "" }), "utf8");
    } catch {
      // The next launch will keep using the current root if persistence fails.
    }
    return;
  }
  writeFileSync(file, JSON.stringify({ path: resolve(path) }, null, 2), "utf8");
}

/**
 * Preserve profiles created before the AsterDesk rename. This runs before the
 * single-instance lock and before host-core receives its data root, so the
 * legacy profile can be copied once without racing an active process. Existing
 * non-empty AsterDesk profiles always win; an empty new profile is safe to
 * populate from the old one.
 */
export function migrateLegacyData(
  app: Pick<UserDataApp, "getPath">,
  development: boolean,
  home: string = homedir(),
): void {
  if (process.env.ASTERDESK_DATA_DIR?.trim()) return;

  const appData = app.getPath("appData");
  migrateIfTargetIsEmpty(
    join(
      appData,
      development
        ? LEGACY_DEVELOPMENT_INSTALLATION_NAME
        : LEGACY_INSTALLATION_NAME,
    ),
    join(appData, development ? DEVELOPMENT_INSTALLATION_NAME : APP_NAME),
  );
  migrateIfTargetIsEmpty(
    join(
      home,
      development
        ? LEGACY_DEVELOPMENT_DATA_DIR_NAME
        : LEGACY_DATA_DIR_NAME,
    ),
    join(
      home,
      development ? DEVELOPMENT_DATA_DIR_NAME : INSTALLATION_DATA_DIR_NAME,
    ),
  );
}

/** The Electron `app` surface this helper needs; kept structural so tests need no Electron. */
export type UserDataApp = {
  commandLine: { hasSwitch(name: string): boolean };
  getPath(name: "appData"): string;
  setPath(name: "userData", path: string): void;
};

/**
 * Give a development build its own `userData` so the single-instance lock
 * does not collide with a shipped app that is already running (D236, ADR 0094).
 * An explicit `--user-data-dir` wins, because that is how the E2E harnesses
 * point a build at a throwaway profile.
 */
export function applyDevelopmentUserData(
  app: UserDataApp,
  development: boolean,
): void {
  if (development && !app.commandLine.hasSwitch("user-data-dir")) {
    app.setPath(
      "userData",
      join(app.getPath("appData"), DEVELOPMENT_INSTALLATION_NAME),
    );
  }
}
