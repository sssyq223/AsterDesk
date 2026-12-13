import i18n from "i18next";

/** Localize first-party command metadata at the renderer boundary. */
export function localizeBuiltinCommand<T extends { id?: string; title: string }>(command: T): T {
  return command.id === "builtin.session.fast"
    ? { ...command, title: i18n.t("chat.fastModeToggle") }
    : command;
}
