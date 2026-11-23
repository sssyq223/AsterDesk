import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
const motion = readFileSync(new URL("../src/lib/use-process-disclosure-motion.ts", import.meta.url), "utf8");
const process = readFileSync(new URL("../src/features/chat/transcript/TurnProcess.tsx", import.meta.url), "utf8");
const processView = readFileSync(new URL("../../../packages/chat-ui/src/transcript.tsx", import.meta.url), "utf8");

test("only explicit settled-turn clicks prepare a short process transition", () => {
  assert.match(motion, /PROCESS_DISCLOSURE_DURATION = 180/);
  assert.match(process, /if \(hasBody && !isActive\) \{\s*motion.prepare\(\);\s*disclosure.toggle\(\)/);
  assert.equal((process.match(/motion.prepare\(/g) ?? []).length, 1);
  assert.match(motion, /const before = pending.current;\s*pending.current = null/);
  assert.match(motion, /if \(!before \|\| !section \|\| !body\) return/);
  assert.match(motion, /prefers-reduced-motion: reduce/);
});

test("process transitions keep disclosure semantics and natural final geometry", () => {
  assert.match(process, /children\(processOpen\)/);
  assert.match(process, /<TurnProcessView sectionRef=\{motion\.ref\} titleRef=\{disclosure\.titleRef\} processOpen=\{processOpen\}/);
  assert.match(processView, /aria-expanded=\{hasBody && !isActive \? processOpen : undefined\}/);
  assert.match(motion, /resize.finished.then/);
  assert.match(motion, /if \(animations.current.includes\(resize\)\) cancel\(\)/);
  assert.match(motion, /animation.cancel\(\)/);
  assert.match(motion, /return cancel/);
  assert.doesNotMatch(motion, /cloneNode|innerHTML|requestAnimationFrame|setInterval|setTimeout|\.style\./);
  assert.doesNotMatch(motion, /\.hidden\s*=|removeAttribute\(["'](?:hidden|inert)/);
});

test("interleaved rows move to their final positions instead of being folded with process steps", () => {
  assert.match(motion, /new Map\(before.rows.map/);
  assert.match(motion, /old && row.rect.height === 0/);
  assert.match(motion, /row.rect.height > 0 && old/);
  assert.match(motion, /const delta = old.rect.top - row.rect.top/);
  assert.match(motion, /position: "absolute"/);
});
