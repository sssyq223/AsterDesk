import { isDeepStrictEqual } from "node:util";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";

// Export only the selected branch. A context edit on a sibling must never
// change this branch, or leave the sibling's unedited data in the copy.
export function exportBranch(source, output, Previous) {
  if (!lstatSync(source).isFile()) throw new Error("Expected a regular file");
  const raw = readFileSync(source);
  const text = new TextDecoder("utf8", { fatal: true }).decode(raw);
  if (!text.endsWith("\n")) throw new Error("Incomplete snapshot");
  const [header, ...rows] = text.trimEnd().split("\n").map(line => JSON.parse(line));
  if (header.type !== "session" || header.version !== 3 || !header.id || !header.cwd || !rows.length)
    throw new Error("Unsupported header");
  const ids = new Set();
  for (const row of rows) {
    if (typeof row.id !== "string" || !row.id || ids.has(row.id) || row.type === "session" ||
        (row.parentId !== null && !ids.has(row.parentId))) throw new Error("Invalid tree");
    ids.add(row.id);
  }
  const current = SessionManager.inMemory(header.cwd, undefined, [header, ...rows]);
  const branch = current.getBranch();
  const entries = new Map();
  const marker = ({ id, parentId, timestamp }) =>
    ({ type: "custom", id, parentId, timestamp, customType: "asterdesk.rollback" });
  for (const row of branch) {
    if (row.type !== "context_edit") {
      entries.set(row.id, row);
      continue;
    }
    const target = entries.get(row.targetId);
    if (!target) throw new Error("Unknown edit target");
    // Preserve IDs used by firstKeptEntryId, even for omitted messages.
    entries.set(row.id, marker(row));
  }
  const latest = new Map(branch.filter(e => e.type === "context_edit").map(e => [e.targetId, e]));
  for (const [id, edit] of latest) {
    const row = entries.get(id);
    if (row.type !== "message" && row.type !== "custom_message") throw new Error("Unsupported edit");
    if (edit.replacement === null) {
      entries.set(id, marker(row));
      continue;
    }
    let content = edit.replacement.content;
    if (typeof content !== "string" && !Array.isArray(content)) throw new Error("Invalid replacement");
    if (row.type === "custom_message") entries.set(id, { ...row, content });
    else {
      if (typeof content === "string" && ["assistant", "toolResult"].includes(row.message.role))
        content = [{ type: "text", text: content }];
      entries.set(id, { ...row, message: { ...row.message, content } });
    }
  }
  const result = [header, ...entries.values()].map(row => JSON.stringify(row)).join("\n") + "\n";
  const old = Previous.inMemory(header.cwd, undefined, result.trimEnd().split("\n").map(line => JSON.parse(line)));
  const replay = manager => manager.buildSessionContext().messages.filter(m => m.role !== "system");
  if (!isDeepStrictEqual(replay(old), replay(current)) || old.getLeafId() !== current.getLeafId())
    throw new Error("Incompatible replay");
  if (!readFileSync(source).equals(raw)) throw new Error("Snapshot changed");
  writeFileSync(output, result, { flag: "wx", mode: 0o600 });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [, , baseline, source, output] = process.argv;
    const sdk = resolve(baseline, "node_modules/@earendil-works/pi-coding-agent");
    if (JSON.parse(readFileSync(resolve(sdk, "package.json"), "utf8")).version !== "0.85.1")
      throw new Error("Wrong SDK");
    const { SessionManager: Previous } = await import(pathToFileURL(resolve(sdk, "dist/index.js")));
    exportBranch(source, output, Previous);
    console.log("Active branch exported for isolated Pi 0.85.1 restore.");
  } catch {
    console.error("Rollback export failed. Do not use the destination. Check the SDK, snapshot and output path.");
    process.exitCode = 1;
  }
}
