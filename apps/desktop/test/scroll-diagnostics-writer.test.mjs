import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createScrollDiagnosticWriter } = await import("../electron/main/scroll-diagnostics.ts");

const UUID = "12345678-1234-4234-8234-123456789abc";
const SOURCES = ["mount", "unmount", "pane-visibility", "capture-start", "native-scroll",
  "reader-input", "resize", "mutation", "composer-layout", "automatic", "activation",
  "revisit", "reveal-frame", "follow", "follow-frame", "message-layout",
  "resize-observer", "mutation-observer", "detail-replace"];
const geometry = () => ({ scrollTop: -12.5, scrollHeight: 1200, clientHeight: 800,
  contentHeight: 1100, paddingBottom: 120, dockHeight: 100, anchorSerial: 1,
  anchorTop: null, anchorDocumentTop: 30.5 });
const sample = (sequence = 1) => ({ sequence, time: 0, sessionId: UUID,
  source: "native-scroll", stage: "event", visible: true, running: true,
  manual: false, pinned: true, reserve: false, dockPending: false, runway: -12.5 });
const batch = (sequence = 1) => ({ version: 1, capture: UUID,
  startedAt: 1_798_000_000_000, dropped: 0, samples: [sample(sequence)] });

async function fixture(t, options) {
  const directory = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "scroll-writer-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "logs", "scroll-diagnostics.jsonl");
  return { directory, file, writer: createScrollDiagnosticWriter(directory, options) };
}
const lines = async file => (await readFile(file, "utf8")).trimEnd().split("\n").map(JSON.parse);

test("creation and empty flush do no filesystem work", async t => {
  const { directory, writer } = await fixture(t);
  await writer.flush();
  await assert.rejects(access(join(directory, "logs")), { code: "ENOENT" });
});

test("writer persists a detached allowlist, all sources/stages and optional hidden geometry", async t => {
  const { file, writer } = await fixture(t);
  const input = batch();
  input.body = "PRIVATE_BODY";
  input.toolArguments = { password: "PRIVATE_ARGUMENT" };
  input.samples = SOURCES.map((source, index) => ({ ...sample(index + 1),
    ...(index === 0 ? {} : geometry()), source, stage: ["event", "before", "after"][index % 3],
    text: "PRIVATE_SAMPLE", toolResult: { secret: "PRIVATE_RESULT" } }));
  input.samples[0].visible = false;
  const expected = { version: 1, capture: UUID, startedAt: input.startedAt, dropped: 0,
    samples: input.samples.map(({ text, toolResult, ...clean }) => clean) };
  const write = writer.write(input);
  input.samples[0].sequence = 900;
  input.samples[1].anchorTop = 900;
  assert.equal(await write, true);
  await writer.flush();
  assert.deepEqual(await lines(file), [expected]);
  assert.equal((await readFile(file, "utf8")).includes("PRIVATE_"), false);
});

test("malformed batches and invalid allowlisted fields are refused without filesystem writes", async t => {
  const errors = [];
  const { directory, writer } = await fixture(t, { onError: error => errors.push(error) });
  for (const invalid of [null, false, 1, "text", [], {}, { ...batch(), samples: [] },
    { ...batch(), samples: Array.from({ length: 81 }, () => sample()) }]) {
    assert.equal(await writer.write(invalid), false);
  }
  const changes = [
    value => { delete value.version; }, value => { value.version = 2; },
    value => { value.capture = "-".repeat(36); }, value => { value.capture = UUID + "x"; },
    ...[-1, NaN, Infinity, "123", Number.MAX_SAFE_INTEGER + 1].map(startedAt => value => { value.startedAt = startedAt; }),
    ...[-1, 0.5, 1e9 + 1, Infinity].map(dropped => value => { value.dropped = dropped; }),
    value => { value.samples = [null]; }, value => { value.samples = [{}]; },
    value => { delete value.samples[0].running; },
    ...[0, -1, 1.5, 1e9 + 1].map(sequence => value => { value.samples[0].sequence = sequence; }),
    ...[-1, NaN, Infinity, 1e9 + 1].map(time => value => { value.samples[0].time = time; }),
    value => { value.samples[0].sessionId = "not-a-uuid"; },
    value => { value.samples[0].source = "text"; }, value => { value.samples[0].stage = "start"; },
    ...["visible", "running", "manual", "pinned", "reserve", "dockPending"].map(key => value => { value.samples[0][key] = 1; }),
    ...[NaN, Infinity, -Infinity, 1e9 + 1, -1e9 - 1, "0"].map(runway => value => { value.samples[0].runway = runway; }),
    ...["scrollTop", "scrollHeight", "clientHeight", "contentHeight", "paddingBottom", "dockHeight", "anchorSerial"].map(key => value => { value.samples[0][key] = null; }),
    value => { value.samples[0].anchorSerial = 1e9 + 1; },
    value => { value.samples[0].anchorTop = "0"; },
    value => { value.samples[0].anchorDocumentTop = Infinity; },
    value => { value.extra = value; }, value => { value.extra = 1n; },
  ];
  for (const change of changes) {
    const value = batch(); change(value);
    assert.equal(await writer.write(value), false, change.toString());
  }
  const throwing = batch();
  Object.defineProperty(throwing, "capture", { get() { throw new Error("PRIVATE_GETTER"); } });
  assert.equal(await writer.write(throwing), false);
  await writer.flush();
  assert.deepEqual(errors, []);
  await assert.rejects(access(join(directory, "logs")), { code: "ENOENT" });
});

test("80 samples and bounded numeric extremes are accepted", async t => {
  const { writer, file } = await fixture(t);
  const input = batch();
  input.dropped = 1e9;
  input.samples = Array.from({ length: 80 }, (_, index) => ({ ...sample(index + 1), ...geometry(),
    time: 1e9, runway: -1e9, scrollTop: 1e9, anchorTop: -1e9, anchorDocumentTop: null }));
  assert.equal(await writer.write(input), true);
  assert.equal((await lines(file))[0].samples.length, 80);
});

test("raw input JSON lines are limited to 64 KiB in UTF-8, including unknown properties", async t => {
  const { writer, file } = await fixture(t);
  const input = { ...batch(), extra: "" };
  input.extra = "x".repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(input) + "\n"));
  assert.equal(Buffer.byteLength(JSON.stringify(input) + "\n"), 64 * 1024);
  assert.equal(await writer.write(input), true);
  input.extra += "x";
  assert.equal(await writer.write(input), false);
  assert.equal(await writer.write({ ...batch(), extra: "界".repeat(23_000) }), false);
  assert.deepEqual(await lines(file), [batch()]);
});

test("at most eight outstanding batches serialize in call order, and flush waits for them", async t => {
  const { writer, file } = await fixture(t);
  const writes = Array.from({ length: 8 }, (_, index) => writer.write(batch(index + 1)));
  const overflow = writer.write(batch(9));
  await writer.flush();
  assert.deepEqual((await lines(file)).map(value => value.samples[0].sequence), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(await Promise.all(writes), Array(8).fill(true));
  assert.equal(await overflow, false);
  assert.equal(await writer.write(batch(10)), true);
});

test("rolling one-second admission allows twelve batches without a fixed-window burst", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { writer, file } = await fixture(t);
  for (let i = 0; i < 6; i++) assert.equal(await writer.write(batch(i + 1)), true);
  now = 500;
  for (let i = 6; i < 12; i++) assert.equal(await writer.write(batch(i + 1)), true);
  now = 999;
  assert.equal(await writer.write(batch()), false);
  now = 1000;
  for (let i = 12; i < 18; i++) assert.equal(await writer.write(batch(i + 1)), true);
  assert.equal(await writer.write(batch()), false);
  now = 1500;
  assert.equal(await writer.write(batch(19)), true);
  await writer.flush();
  assert.equal((await lines(file)).length, 19);
});

test("rotation is serialized, respects the byte threshold, and keeps only the previous file", async t => {
  const size = Buffer.byteLength(JSON.stringify(batch()) + "\n");
  const { writer, file } = await fixture(t, { maxBytes: size * 2 });
  assert.deepEqual(await Promise.all([writer.write(batch(1)), writer.write(batch(2))]), [true, true]);
  await assert.rejects(access(file + ".1"), { code: "ENOENT" });
  assert.deepEqual(await Promise.all([writer.write(batch(3)), writer.write(batch(4)), writer.write(batch(5))]), [true, true, true]);
  await writer.flush();
  assert.deepEqual((await lines(file + ".1")).map(value => value.samples[0].sequence), [3, 4]);
  assert.deepEqual((await lines(file)).map(value => value.samples[0].sequence), [5]);
  assert.ok((await stat(file + ".1")).size <= size * 2);
  await assert.rejects(access(file + ".2"), { code: "ENOENT" });
});

test("default rotation is 2 MiB; a batch larger than a configured file is rejected lazily", async t => {
  const { writer, file, directory } = await fixture(t);
  await mkdir(join(directory, "logs"));
  await writeFile(file, "x".repeat(2 * 1024 * 1024));
  assert.equal(await writer.write(batch()), true);
  assert.equal((await stat(file + ".1")).size, 2 * 1024 * 1024);
  assert.deepEqual(await lines(file), [batch()]);
  const small = await fixture(t, { maxBytes: 1 });
  assert.equal(await small.writer.write(batch()), false);
  await assert.rejects(access(join(small.directory, "logs")), { code: "ENOENT" });
  assert.throws(() => createScrollDiagnosticWriter(directory, { maxBytes: 0 }), RangeError);
});

test("I/O errors reach onError and flush, and queued writes recover without clearing the error", async t => {
  const errors = [];
  const { writer, file, directory } = await fixture(t, { onError: error => errors.push(error) });
  const logs = join(directory, "logs");
  await writeFile(logs, "blocked");
  assert.equal(await writer.write(batch(1)), false);
  assert.equal(errors.length, 1);
  await rm(logs);
  assert.equal(await writer.write(batch(2)), true);
  await assert.rejects(writer.flush(), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], errors[0]);
    return true;
  });
  await writer.flush();
  assert.deepEqual(await lines(file), [batch(2)]);
});

test("rotation failures preserve the current file and remain observable before recovery", async t => {
  const errors = [];
  const size = Buffer.byteLength(JSON.stringify(batch()) + "\n");
  const { writer, file } = await fixture(t, { maxBytes: size, onError: error => errors.push(error) });
  assert.equal(await writer.write(batch(1)), true);
  await mkdir(file + ".1");
  await writeFile(join(file + ".1", "blocker"), "blocked");
  assert.equal(await writer.write(batch(2)), false);
  assert.equal(errors.length, 1);
  await assert.rejects(writer.flush(), AggregateError);
  assert.deepEqual(await lines(file), [batch(1)]);
  await rm(file + ".1", { recursive: true });
  assert.equal(await writer.write(batch(3)), true);
  await writer.flush();
  assert.deepEqual(await lines(file), [batch(3)]);
});

test("flush retains failures without an observer and reports throwing observers without poisoning writes", async t => {
  const { writer, directory } = await fixture(t);
  await writeFile(join(directory, "logs"), "blocked");
  const write = writer.write(batch());
  const flushed = assert.rejects(writer.flush(), AggregateError);
  assert.equal(await write, false);
  await flushed;
  await writer.flush();

  const observerFailure = new Error("observer failed");
  const next = await fixture(t, { onError() { throw observerFailure; } });
  await writeFile(join(next.directory, "logs"), "blocked");
  assert.equal(await next.writer.write(batch()), false);
  await assert.rejects(next.writer.flush(), error => {
    assert.ok(error instanceof AggregateError);
    assert.ok(error.errors[0] instanceof AggregateError);
    assert.ok(error.errors[0].errors.includes(observerFailure));
    return true;
  });
  await rm(join(next.directory, "logs"));
  assert.equal(await next.writer.write(batch()), true);
  await next.writer.flush();
});

test("raw input encoding cannot mutate the validated header or sample into private strings", async t => {
  const { writer, file } = await fixture(t);
  const input = batch();
  let reads = 0;
  Object.defineProperty(input.samples[0], "sessionId", { enumerable: true,
    get: () => reads++ === 0 ? UUID : "PRIVATE_SESSION" });
  input.extra = { toJSON() {
    input.capture = "PRIVATE_CAPTURE";
    input.startedAt = "PRIVATE_TIMESTAMP";
    input.dropped = "PRIVATE_DROPPED";
    return {};
  } };
  assert.equal(await writer.write(input), true);
  assert.deepEqual(await lines(file), [batch()]);
  assert.equal((await readFile(file, "utf8")).includes("PRIVATE_"), false);
});

test("append failures are visible and a subsequent write reuses the queue", async t => {
  const errors = [];
  const { writer, file } = await fixture(t, { onError: error => errors.push(error) });
  await mkdir(file, { recursive: true });
  assert.equal(await writer.write(batch(1)), false);
  assert.equal(errors.length, 1);
  await assert.rejects(writer.flush(), AggregateError);
  await rm(file, { recursive: true });
  assert.equal(await writer.write(batch(2)), true);
  await writer.flush();
  assert.deepEqual(await lines(file), [batch(2)]);
});

test("flush counts every unobserved failure while retaining only bounded latest-error detail", async t => {
  const errors = [];
  const { writer, directory } = await fixture(t, { onError: error => errors.push(error) });
  await writeFile(join(directory, "logs"), "blocked");
  const writes = [writer.write(batch(1)), writer.write(batch(2)), writer.write(batch(3))];
  await assert.rejects(writer.flush(), error => {
    assert.match(error.message, /failed 3 batch/);
    assert.deepEqual(error.errors, [errors.at(-1)]);
    return true;
  });
  assert.deepEqual(await Promise.all(writes), [false, false, false]);
  assert.equal(errors.length, 3);
  await writer.flush();
  assert.equal(await writer.write(batch(4)), false);
  await assert.rejects(writer.flush(), /failed 1 batch/);
});
const detailRow = () => ({ id: 1, kind: "assistant", change: "changed", index: 0,
  beforeIndex: 0, top: -12.5, height: 0, beforeTop: -30.5, beforeHeight: 100.5,
  blocks: 0, parts: 0, expanded: 0, collapsed: 0, text: 0, thinking: 0, tools: 0 });
const rowDiff = () => ({ phase: "detail-before", baseline: 0, total: 100_000,
  omitted: 0, rows: [detailRow()] });
const detailedBatch = (sequence = 1) => {
  const value = batch(sequence);
  value.samples[0] = { ...value.samples[0], ...geometry(), rowDiff: rowDiff() };
  return value;
};

test("row diffs persist all phases, kinds, changes and numeric boundaries as detached JSONL", async t => {
  const { writer, file } = await fixture(t);
  const input = detailedBatch();
  input.samples = ["detail-before", "detail-after", "layout"].map((phase, index) => ({
    ...sample(index + 1), ...geometry(), source: "detail-replace",
    rowDiff: { ...rowDiff(), phase, rows: Array.from({ length: 40 }, (_, row) => ({
      ...detailRow(), id: row + 1, index: row,
      kind: ["user", "assistant", "tool", "system", "other"][row % 5],
      change: ["added", "removed", "changed", "unchanged"][row % 4],
    })) },
  }));
  input.samples[0].rowDiff.rows[0] = { id: 1, kind: "other", change: "removed", index: 0 };
  input.samples[1].rowDiff = { phase: "detail-after", baseline: 1e9 + 1, total: 0,
    omitted: 1e9 + 1, rows: [] };
  Object.assign(input.samples[2].rowDiff.rows[0], { id: 1e9 + 1, index: 1e9 + 1,
    beforeIndex: 1e9 + 1, top: -Number.MAX_VALUE, height: Number.MAX_VALUE,
    beforeTop: Number.MAX_VALUE, beforeHeight: 0 });
  const expected = structuredClone(input);
  const write = writer.write(input);
  input.samples[0].rowDiff.rows[0].id = "PRIVATE_ID";
  input.samples[0].rowDiff.rows.push({ body: "PRIVATE_BODY" });
  input.samples[2].rowDiff.phase = "PRIVATE_PHASE";
  assert.equal(await write, true);
  assert.equal(await writer.write(batch(4)), true);
  await writer.flush();
  assert.deepEqual(await lines(file), [expected, batch(4)]);
  assert.equal((await readFile(file, "utf8")).includes("PRIVATE_"), false);
});

test("row diff allowlists discard raw ids, bodies, classes and arbitrary nested properties", async t => {
  const { writer, file } = await fixture(t);
  const input = detailedBatch();
  const expected = structuredClone(input);
  input.samples[0].rowDiff.messageId = "PRIVATE_MESSAGE";
  input.samples[0].rowDiff.body = "PRIVATE_BODY";
  input.samples[0].rowDiff.extra = { secret: "PRIVATE_SECRET" };
  Object.assign(input.samples[0].rowDiff.rows[0], { messageId: "PRIVATE_ROW",
    body: "PRIVATE_TEXT", className: "PRIVATE_CLASS", class: "PRIVATE_CLASS",
    arbitrary: "PRIVATE_STRING", nested: { id: "PRIVATE_NESTED" } });
  let reads = 0;
  Object.defineProperty(input.samples[0].rowDiff.rows[0], "id", { enumerable: true,
    get: () => reads++ === 0 ? 1 : "PRIVATE_GETTER" });
  input.extra = { toJSON() {
    input.samples[0].rowDiff.baseline = "PRIVATE_BASELINE";
    input.samples[0].rowDiff.rows[0].text = "PRIVATE_COUNTER";
    return {};
  } };
  assert.equal(await writer.write(input), true);
  await writer.flush();
  assert.deepEqual(await lines(file), [expected]);
  assert.equal((await readFile(file, "utf8")).includes("PRIVATE_"), false);
});

test("invalid row diff fields reject the entire batch without I/O, errors or admission consumption", async t => {
  const errors = [];
  const { writer, directory, file } = await fixture(t, { onError: error => errors.push(error) });
  const invalidCounts = [-1, 0.5, NaN, Infinity, -Infinity, "PRIVATE_COUNT", null];
  const changes = [
    ...[null, [], "PRIVATE_DIFF", 1, false].map(value => diff => value),
    ...["phase", "baseline", "total", "omitted", "rows"].map(key => diff => { delete diff[key]; return diff; }),
    ...[null, "PRIVATE_PHASE", "before", 0].map(phase => diff => ({ ...diff, phase })),
    ...["baseline", "omitted", "total"].flatMap(key => invalidCounts.map(value => diff => ({ ...diff, [key]: value }))),
    diff => ({ ...diff, total: 100_001 }),
    ...[null, {}, "PRIVATE_ROWS", Array(1), [null], [1], [[]], Array.from({ length: 41 }, detailRow)]
      .map(rows => diff => ({ ...diff, rows })),
    ...["id", "kind", "change", "index"].map(key => diff => { delete diff.rows[0][key]; return diff; }),
    ...[...invalidCounts, 0].map(id => diff => { diff.rows[0].id = id; return diff; }),
    ...invalidCounts.map(index => diff => { diff.rows[0].index = index; return diff; }),
    ...["PRIVATE_KIND", "message", 1, null].map(kind => diff => { diff.rows[0].kind = kind; return diff; }),
    ...["PRIVATE_CHANGE", "updated", 1, null].map(change => diff => { diff.rows[0].change = change; return diff; }),
    ...["beforeIndex", "blocks", "parts", "expanded", "collapsed", "text", "thinking", "tools"]
      .flatMap(key => invalidCounts.map(value => diff => { diff.rows[0][key] = value; return diff; })),
    ...["top", "beforeTop", "height", "beforeHeight"]
      .flatMap(key => [NaN, Infinity, -Infinity, "PRIVATE_GEOMETRY", null]
        .map(value => diff => { diff.rows[0][key] = value; return diff; })),
    ...["height", "beforeHeight"].map(key => diff => { diff.rows[0][key] = -0.1; return diff; }),
  ];
  for (const change of changes) {
    const value = detailedBatch();
    value.samples[0].rowDiff = change(value.samples[0].rowDiff);
    value.samples.unshift(sample(2));
    assert.equal(await writer.write(value), false, change.toString());
  }
  const throwing = detailedBatch();
  Object.defineProperty(throwing.samples[0].rowDiff.rows[0], "top", {
    get() { throw new Error("PRIVATE_GETTER"); },
  });
  assert.equal(await writer.write(throwing), false);
  await writer.flush();
  assert.deepEqual(errors, []);
  await assert.rejects(access(join(directory, "logs")), { code: "ENOENT" });
  assert.equal(await writer.write(detailedBatch()), true);
  assert.equal((await lines(file)).length, 1);
});

test("row diff batches retain the 80 sample and 64 KiB input/output limits", async t => {
  const { writer, file } = await fixture(t);
  const input = detailedBatch();
  input.samples = Array.from({ length: 80 }, (_, index) => sample(index + 1));
  input.samples[0].rowDiff = { ...rowDiff(), rows: Array.from({ length: 40 }, detailRow) };
  const expected = structuredClone(input);
  input.extra = "";
  input.extra = "x".repeat(64 * 1024 - Buffer.byteLength(JSON.stringify(input) + "\n"));
  assert.equal(Buffer.byteLength(JSON.stringify(input) + "\n"), 64 * 1024);
  assert.equal(await writer.write(input), true);
  input.extra += "x";
  assert.equal(await writer.write(input), false);
  assert.equal(await writer.write({ ...expected, samples: [...expected.samples, sample(81)] }), false);
  const oversized = structuredClone(expected);
  oversized.samples.forEach(sample => { sample.rowDiff = expected.samples[0].rowDiff; });
  assert.ok(Buffer.byteLength(JSON.stringify(oversized) + "\n") > 64 * 1024);
  assert.equal(await writer.write(oversized), false);
  oversized.samples.toJSON = () => [];
  assert.ok(Buffer.byteLength(JSON.stringify(oversized) + "\n") < 64 * 1024);
  assert.equal(await writer.write(oversized), false);
  await writer.flush();
  assert.deepEqual(await lines(file), [expected]);
  assert.ok((await stat(file)).size <= 64 * 1024);
});

test("row diff batches preserve the eight-pending and twelve-per-second queue bounds", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const { writer, file } = await fixture(t);
  const writes = Array.from({ length: 8 }, (_, index) => writer.write(detailedBatch(index + 1)));
  assert.equal(await writer.write(detailedBatch(9)), false);
  await writer.flush();
  assert.deepEqual(await Promise.all(writes), Array(8).fill(true));
  for (let i = 9; i <= 12; i++) assert.equal(await writer.write(detailedBatch(i)), true);
  assert.equal(await writer.write(detailedBatch(13)), false);
  now = 1000;
  assert.equal(await writer.write(detailedBatch(13)), true);
  await writer.flush();
  const persisted = await lines(file);
  assert.deepEqual(persisted.map(value => value.samples[0].sequence),
    Array.from({ length: 13 }, (_, index) => index + 1));
  assert.ok(persisted.every(value => value.samples[0].rowDiff.rows[0].id === 1));
});
