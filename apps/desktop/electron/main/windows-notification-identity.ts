import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

type RegistryError = Error & { code?: string | number };

function registry(args: string[]): Promise<string> {
  // No shell: artwork paths and display names are individual arguments.
  const executable = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
  return new Promise((resolve, reject) => {
    execFile(executable, args, { windowsHide: true, timeout: 3000, encoding: "utf8" }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function registeredValue(key: string, name: string): Promise<string | undefined> {
  try {
    const output = await registry(["query", key, "/v", name]);
    return output.split(/\r?\n/).map(line => line.trim()).find(line => line.startsWith(`${name} `))
      ?.replace(/^\S+\s+REG_(?:EXPAND_)?SZ\s+/, "");
  } catch (error) {
    // reg.exe returns 1 when the key/value is absent. A subsequent write must
    // still succeed; access failures are propagated by that write.
    if ((error as RegistryError).code === 1) return undefined;
    throw error;
  }
}

/** Register Win32 notification header assets without changing COM activation. */
export async function registerWindowsNotificationIdentity(input: {
  appId: string;
  displayName: string;
  iconSource: string;
  cacheDirectory: string;
}): Promise<"ready" | "updated"> {
  const bytes = await readFile(input.iconSource);
  const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const iconPath = join(input.cacheDirectory, `notification-icon-${digest}.png`);
  await mkdir(input.cacheDirectory, { recursive: true });
  // Portable resources may live in an ephemeral extraction directory. Preserve
  // the PNG in the profile, including for notifications shown after app exit.
  try {
    if (!(await readFile(iconPath)).equals(bytes)) await writeFile(iconPath, bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await writeFile(iconPath, bytes);
  }

  const key = `HKCU\\Software\\Classes\\AppUserModelId\\${input.appId}`;
  let changed = false;
  for (const [name, value] of [["DisplayName", input.displayName], ["IconUri", iconPath]]) {
    if (await registeredValue(key, name) === value) continue;
    await registry(["add", key, "/v", name, "/t", "REG_SZ", "/d", value, "/f"]);
    changed = true;
  }
  return changed ? "updated" : "ready";
}
