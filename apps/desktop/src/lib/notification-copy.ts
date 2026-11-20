import type { TFunction } from "i18next";

/** Native banners and the inbox share the same actionable error description.
 * Unknown codes remain available in conversation details, not banner copy. */
export function notificationFailureBody(t: TFunction, code?: string | null): string {
  const fallback = t("notifications.failedBody");
  if (!code || !/^[A-Z][A-Z0-9_]*$/.test(code)) return fallback;
  const key = `errors.${code}`;
  const description = t(key, { defaultValue: "" }).trim();
  if (!description || description === key) return fallback;
  return `${description} ${t("notifications.openDetails")}`;
}
