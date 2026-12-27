import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

// Never use SessionManager.open for a preflight. SDK readers can repair JSONL.
// Check all branches, including inactive edits that an older reader ignores.
async function inspect(file) {
  const stream = createReadStream(file, { encoding: "utf8" });
  let header = false;
  let edited = false;
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (!header) {
        if (row?.type !== "session" || row.version !== 3 || !row.id) throw new Error("Unknown native format");
        header = true;
      } else if (typeof row?.type !== "string" || row.type === "session") {
        throw new Error("Invalid entry");
      } else if (row.type === "context_edit") edited = true;
    }
    if (!header) throw new Error("Missing header");
    return edited;
  } finally {
    stream.destroy();
  }
}

async function scan(path) {
  const stat = await lstat(path);
  if (stat.isDirectory()) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (entry.isFile() && !entry.name.toLowerCase().endsWith(".jsonl")) continue;
      await scan(join(path, entry.name));
    }
    return;
  }
  if (!stat.isFile()) throw new Error("Non-regular entry");
  if (await inspect(path)) edited++;
  checked++;
}

let checked = 0;
let edited = 0;
try {
  if (process.argv.length !== 3) throw new Error("Expected one snapshot path");
  await scan(process.argv[2]);
  if (!checked) throw new Error("No sessions");
  console.log("Native Pi v3 files checked: %d. Files with context edits: %d.", checked, edited);
  if (edited) {
    console.error("Block downgrade: Pi 0.85.1 can replay omitted or replaced content.");
    process.exitCode = 2;
  } else {
    console.log("No context edits detected. A separate restore rehearsal is still required.");
  }
} catch {
  // JSON parser errors can contain conversation text. Never print them.
  console.error("Block downgrade: supply one readable, nonempty native Pi v3 JSONL snapshot file or directory without links.");
  process.exitCode = 1;
}
