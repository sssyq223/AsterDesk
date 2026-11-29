import { isAbsolute, win32 } from "node:path";

export const SHELL_INSTRUCTION_TARGET_GUIDANCE = "Instruction preflight recognizes only a literal absolute leading cd/Set-Location or git -C directory. For dynamic paths, scripts, later directory changes or other file targets, first Read an authorized absolute file in each target directory and review its rules before running the command. This preflight never grants tool execution permission.";

/** One complete literal word; adjacent quoting/expansion is intentionally declined. */
function literalWord(input: string, dialect: string): { value: string; tail: string } | undefined {
  const literal = /^(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()[\]{}'"`$]+))/.exec(input);
  if (!literal) return undefined;
  const value = literal[1] ?? literal[2] ?? literal[3];
  const tail = input.slice(literal[0].length);
  if (!value || /[\0\r\n$`%!^]/.test(value) ||
      (dialect === "cmd" && literal[1] !== undefined) ||
      (dialect === "posix" && value.includes("\\")) ||
      (tail && !/^[\s;&|<>]/.test(tail))) return undefined;
  return { value, tail };
}

/** Deliberately a narrow literal prefix recognizer, not a shell parser. */
export function instructionShellTarget(command: string, dialect: string): string | undefined {
  if (/[\0\r\n]/.test(command)) return undefined;
  const git = /^\s*git\s+(-C)\s+/i.exec(command);
  const prefix = git ?? /^\s*(?:cd(?:\s+\/d)?|Set-Location(?:\s+-(?:LiteralPath|Path))?)\s+/i.exec(command);
  if (!prefix || (git && git[1] !== "-C")) return undefined;
  const directory = literalWord(command.slice(prefix[0].length), dialect);
  if (!directory || (!isAbsolute(directory.value) && !win32.isAbsolute(directory.value))) return undefined;
  if (git) {
    // Tokenize complete words so quoted spaces stay inside a directory/argument.
    // Any further -C (including the joined spelling) or shell program is ambiguous.
    let tail = directory.tail.trimStart();
    while (tail) {
      const word = literalWord(tail, dialect);
      if (!word || word.value.startsWith("-C")) return undefined;
      tail = word.tail.trimStart();
    }
  } else if (!/^\s*(?:;|&&|$)/.test(directory.tail)) return undefined;
  return directory.value;
}
