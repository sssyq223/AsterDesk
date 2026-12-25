import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  HostProcess as RuntimeHostProcess,
  type DiagnosedHostFailure,
  type StderrHandler,
} from "@asterdesk/host-runtime";
import { ErrorCodes } from "@asterdesk/shared";
import {
  GlibcUnsupportedError,
  glibcMissingSymbol,
} from "./linux-glibc";
import { DbSchemaTooNewError, parseSchemaTooNew } from "./host-boot-diagnostics";
import { redactValue } from "./logger";

export type {
  HostNotificationHandler,
  ProcessExitHandler,
  StderrHandler,
} from "@asterdesk/host-runtime";

function resolveHostBinary(): string {
  if (process.env.ASTERDESK_HOST_BIN && existsSync(process.env.ASTERDESK_HOST_BIN)) {
    return process.env.ASTERDESK_HOST_BIN;
  }
  const exe = process.platform === "win32" ? ".exe" : "";
  const candidates = [
    // packaged resources
    join(process.resourcesPath || "", `bin/asterdesk-host-core${exe}`),
    // monorepo dev/build
    join(__dirname, `../../../../target/debug/asterdesk-host-core${exe}`),
    join(__dirname, `../../../../target/release/asterdesk-host-core${exe}`),
  ];
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  throw new Error(
    "host-core binary not found. Run `cargo build -p host-core` first.",
  );
}

/**
 * Directories holding the plugins this build ships, or an empty list when it
 * ships none.
 *
 * Mirrors `resolveBuiltinSkillPath`: electron-builder copies
 * `resources/plugins` (and bundled sources under the repository `plugins/`
 * directory) to `<resources>/plugins`, and a source checkout reaches the same
 * trees relatively.
 */
export function resolveBuiltinPluginsDirs(): string[] {
  const candidates = [
    join(process.resourcesPath || "", "plugins"),
    join(__dirname, "../../resources/plugins"),
    join(__dirname, "../../../resources/plugins"),
  ];
  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue;
    const dirs = [candidate];
    const voiceSource = join(__dirname, "../../../../plugins/pi.live-voice");
    if (
      !existsSync(join(candidate, "pi.live-voice")) &&
      existsSync(voiceSource)
    ) {
      dirs.push(voiceSource);
    }
    return dirs;
  }
  return [];
}

/**
 * Name the two boot refusals the desktop phrases for the user (D380): a data
 * directory newer than this build, and a glibc below the packaged floor. The
 * schema refusal is checked first because its stderr line is the more specific
 * one; anything else stays the generic `HOST_UNAVAILABLE` transport error.
 */
export function diagnoseHostFailure({
  lastStderr,
  message,
}: {
  lastStderr: string;
  message: string;
}): DiagnosedHostFailure | null {
  const schema = parseSchemaTooNew(lastStderr) ?? parseSchemaTooNew(message);
  if (schema) {
    return Object.assign(new DbSchemaTooNewError(schema), {
      errorCode: ErrorCodes.HOST_UNAVAILABLE,
    });
  }
  if (glibcMissingSymbol(lastStderr) || glibcMissingSymbol(message)) {
    return Object.assign(new GlibcUnsupportedError(), {
      errorCode: ErrorCodes.HOST_UNAVAILABLE,
    });
  }
  return null;
}

function fallbackStderrLogger(text: string): void {
  console.error(
    `[host/runtime] ${JSON.stringify({
      ts: new Date().toISOString(),
      level: "info",
      channel: "host",
      category: "runtime",
      event: "child.process.stderr",
      message: "child process stderr",
      data: { output: redactValue(text.trimEnd()) },
    })}`,
  );
}

/**
 * The desktop's host-core child: the shared stdio transport from
 * `@asterdesk/host-runtime` plus the two things only Electron knows — where
 * this build keeps the binary and its bundled plugins, and how to name the
 * boot refusals the renderer phrases.
 */
export class HostProcess extends RuntimeHostProcess {
  constructor(dataDir: string, onStderr?: StderrHandler) {
    const builtinPlugins = resolveBuiltinPluginsDirs();
    super({
      binaryPath: resolveHostBinary(),
      dataDir,
      // Only Electron knows whether this build runs from `resources/` or a
      // source checkout, so it resolves the bundled-plugin directories and
      // host-core simply reconciles its registry against them (ADR 0105).
      env:
        builtinPlugins.length > 0
          ? { ASTERDESK_BUILTIN_PLUGINS_DIR: builtinPlugins.join(delimiter) }
          : {},
      onStderr: onStderr ?? fallbackStderrLogger,
      diagnoseFailure: diagnoseHostFailure,
    });
  }
}
