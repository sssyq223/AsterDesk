/**
 * Enumerate instruction targets without changing execution arguments.
 * Only Edit's body-free MV header adds a second file; host-core still owns
 * complete Edit parsing, validation, permissions and execution.
 */
// Match Rust's char::is_whitespace, including NEL and excluding the BOM.
const trimEditWhitespace = (value: string): string =>
  value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
export function instructionFileTargets(toolName: string, params: unknown): string[] {
  if (!params || typeof params !== "object" || !("path" in params) || typeof params.path !== "string") return [];
  const paths = new Set([params.path]);
  if (toolName === "Edit" && "ops" in params && typeof params.ops === "string") {
    for (const row of params.ops.split(/\r?\n/)) {
      const match = /^MV\p{White_Space}+([\s\S]+)$/u.exec(trimEditWhitespace(row));
      if (!match) continue;
      const raw = trimEditWhitespace(match[1]);
      const quoted = (raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"));
      const destination = quoted ? raw.slice(1, -1) : raw;
      if (destination) paths.add(destination);
    }
  }
  return [...paths];
}
