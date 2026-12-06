/** Profile-local audio preferences. Asset IDs never contain filesystem paths. */
export type NotificationSound =
  | { mode: "system" | "off" }
  | { mode: "custom"; assetId: string; name: string };

export const NOTIFICATION_SOUND_MAX_BYTES = 5 * 1024 * 1024;
export const NOTIFICATION_SOUND_ASSET_ID = /^[a-f0-9]{64}\.(mp3|wav|ogg)$/;

export function validateNotificationSound(value: unknown): NotificationSound {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid notification sound");
  }
  const input = value as Record<string, unknown>;
  if (input.mode === "system" || input.mode === "off") return { mode: input.mode };
  if (
    input.mode === "custom" &&
    typeof input.assetId === "string" && NOTIFICATION_SOUND_ASSET_ID.test(input.assetId) &&
    typeof input.name === "string" && input.name.trim().length > 0 && input.name.length <= 160 &&
    !/[\u0000-\u001f\u007f/\\]/.test(input.name)
  ) {
    return { mode: "custom", assetId: input.assetId, name: input.name.trim() };
  }
  throw new Error("Invalid notification sound");
}
