import { describe, expect, it } from "vitest";
import { instructionShellTarget } from "./instruction-shell-target.js";

describe("literal shell instruction target tokenization", () => {
  it.each([
    ['git -C "/external/repo with spaces" status', "posix", "/external/repo with spaces"],
    ["git -C '/external/repo with spaces' status", "posix", "/external/repo with spaces"],
    ['git -C "D:\\repo with spaces" status', "powershell", "D:\\repo with spaces"],
    ['git -C "D:\\repo with spaces" status', "cmd", "D:\\repo with spaces"],
    ['git -C "/external/equals=name" status', "posix", "/external/equals=name"],
    ['git -C "/external/path -C text" status', "posix", "/external/path -C text"],
    ['cd "/external/repo with spaces" && echo ok', "posix", "/external/repo with spaces"],
    ["Set-Location -LiteralPath 'D:\\repo with spaces'; Get-Item .", "powershell", "D:\\repo with spaces"],
  ])("preserves a quoted literal directory in %s", (command, dialect, expected) => {
    expect(instructionShellTarget(command, dialect)).toBe(expected);
  });

  it.each([
    ['git -C "repo with spaces" status', "posix"],
    ['ROOT="/external/repo with spaces" git -C "$ROOT" status', "posix"],
    ['ROOT="/external/repo with spaces"; git -C "$ROOT" status', "posix"],
    ['$root="D:\\repo with spaces"; git -C $root status', "powershell"],
    ['set "ROOT=D:\\repo with spaces" && git -C "%ROOT%" status', "cmd"],
    ['git -C "/external/repo"suffix status', "posix"],
    ['git -C "/external/$ROOT" status', "posix"],
    ['git -C "$(pwd)/external" status', "posix"],
    ['git -C "/external/repo" -C child status', "posix"],
    ['git -C "/external/repo" -Cchild status', "posix"],
    ['git -c "/external/repo" status', "posix"],
    ['git -C "/external/repo" status; cd /another; echo changed', "posix"],
    ['git -C "/external/repo" status && git -C /another status', "posix"],
    ['git -C "unterminated status', "posix"],
    ["git -C 'D:\\repo with spaces' status", "cmd"],
  ])("declines ambiguous, relative or dynamic command %s", (command, dialect) => {
    expect(instructionShellTarget(command, dialect)).toBeUndefined();
  });
});
