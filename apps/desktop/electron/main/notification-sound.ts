import { createHash } from "node:crypto";
import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import {
  NOTIFICATION_SOUND_MAX_BYTES,
  validateNotificationSound,
  type NotificationSound,
} from "@asterdesk/shared";

export type PreparedNotificationSound = { silent: boolean; play?: (eligible?: () => boolean) => Promise<void> };
export type NotificationAudioPlayer = { play(dataUrl: string): Promise<void>; stop(): void };

async function readAudio(path: string): Promise<Buffer> {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > NOTIFICATION_SOUND_MAX_BYTES) {
      throw new Error("Notification audio must be a nonempty file of at most 5 MB");
    }
    // Bound the read even if the source grows after stat().
    const bytes = Buffer.alloc(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const result = await file.read(bytes, length, bytes.length - length, null);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    if (length !== stat.size) throw new Error("Notification audio changed during import");
    return bytes.subarray(0, length);
  } finally {
    await file.close();
  }
}

function audioType(bytes: Buffer): { extension: string; mime: string } {
  if (bytes.subarray(0, 3).toString() === "ID3" || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return { extension: ".mp3", mime: "audio/mpeg" };
  }
  if (bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WAVE") {
    return { extension: ".wav", mime: "audio/wav" };
  }
  if (bytes.subarray(0, 4).toString() === "OggS") return { extension: ".ogg", mime: "audio/ogg" };
  throw new Error("Unsupported notification audio");
}

function assetId(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex") + audioType(bytes).extension;
}

/** Only call with a path returned by the native file picker, never renderer input. */
export async function importNotificationSound(path: string, directory: string): Promise<NotificationSound> {
  const bytes = await readAudio(path);
  const type = audioType(bytes);
  if (extname(path).toLowerCase() !== type.extension) throw new Error("Audio format does not match its extension");
  const id = assetId(bytes);
  const sound = validateNotificationSound({
    mode: "custom", assetId: id,
    name: basename(path).replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 160),
  });
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(join(directory, id), bytes, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A previous immutable import must still match its content-addressed name.
    await readNotificationSound(sound, directory);
  }
  return sound;
}

export async function readNotificationSound(input: unknown, directory: string): Promise<string> {
  const sound = validateNotificationSound(input);
  if (sound.mode !== "custom") throw new Error("Custom notification audio required");
  const root = await realpath(directory);
  const path = await realpath(join(root, sound.assetId));
  if (dirname(path) !== root) throw new Error("Notification audio escaped its profile");
  const bytes = await readAudio(path);
  if (assetId(bytes) !== sound.assetId) throw new Error("Notification audio is corrupt");
  return `data:${audioType(bytes).mime};base64,${bytes.toString("base64")}`;
}

/** Main owns playback so hiding/reloading the chat renderer cannot drop audio. */
export function createNotificationSoundService(deps: {
  directory: string;
  getSettings(): Promise<{ notificationSound?: unknown }>;
  player: NotificationAudioPlayer;
}) {
  let generation = 0;
  let disposed = false;
  let previewOwner: object | undefined;
  let lastPreference: string | undefined;

  function stop() {
    generation++;
    previewOwner = undefined;
    deps.player.stop();
  }

  async function play(input: unknown, expectedGeneration = generation, owner?: object, eligible?: () => boolean) {
    const data = await readNotificationSound(input, deps.directory);
    if (disposed || generation !== expectedGeneration || (owner && previewOwner !== owner) || (eligible && !eligible())) return;
    if (!owner) previewOwner = undefined;
    await deps.player.play(data);
  }

  async function prepare(): Promise<PreparedNotificationSound> {
    const version = generation;
    const settings = await deps.getSettings();
    if (disposed || version !== generation) return { silent: true };
    const sound = settings.notificationSound === undefined
      ? { mode: "system" as const }
      : validateNotificationSound(settings.notificationSound);
    lastPreference = JSON.stringify(sound);
    if (sound.mode === "system") return { silent: false };
    return { silent: true, ...(sound.mode === "custom" ? { play: (eligible?: () => boolean) => play(sound, version, undefined, eligible) } : {}) };
  }

  return {
    prepare,
    async preview(input: unknown) {
      if (disposed) throw new Error("Notification audio is disposed");
      stop();
      const owner = {};
      previewOwner = owner;
      try { await play(input, generation, owner); }
      finally { if (previewOwner === owner) previewOwner = undefined; }
    },
    stopPreview() { if (previewOwner) stop(); },
    applySettings(input: unknown) {
      const preference = JSON.stringify(validateNotificationSound(input));
      if (preference !== lastPreference) stop();
      lastPreference = preference;
    },
    stop,
    dispose() { disposed = true; stop(); },
  };
}
