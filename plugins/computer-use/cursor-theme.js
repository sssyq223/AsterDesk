"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { crc32 } = require("node:zlib");
const shape = require("./cursor-style.json");
const runFile = promisify(execFile);
const ACTIONS = ["idle", "observe", "click", "drag", "scroll", "text", "key", "navigate", "app", "transfer", "record", "system"];

function paletteOf(value) {
  const valid = (v) => typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v);
  return { fill: valid(value?.fill) ? value.fill.toUpperCase() : "#000000",
    stroke: valid(value?.stroke) ? value.stroke.toUpperCase() : "#FFFFFF" };
}

// A tiny stored ZIP writer for our own bounded JSON entries; it never extracts
// archives or accepts paths/content from pages or model tool arguments.
function zip(entries) {
  const files = [], directory = []; let offset = 0;
  for (const [name, value] of entries) {
    const filename = Buffer.from(name), data = Buffer.from(JSON.stringify(value));
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(33, 12); header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18); header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4);
    header.copy(central, 6, 4, 30); central.writeUInt32LE(offset, 42);
    files.push(header, filename, data); directory.push(central, filename);
    offset += header.length + filename.length + data.length;
  }
  const index = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, index, end]);
}

function themeSource(palette, id) {
  const k = (value) => ({ a: 0, k: value });
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).concat(1);
  const transform = { o: k(100), r: k(0), p: k([0, 0]), a: k([0, 0]), s: k([100, 100]) };
  const animation = { v: "5.12.2", fr: 30, ip: 0, op: 1, w: shape.canvas, h: shape.canvas,
    nm: "AsterDesk pointer", ddd: 0, assets: [], layers: [{ ddd: 0, ind: 1, ty: 4,
      nm: "Pointer", sr: 1, ks: transform, ao: 0, ip: 0, op: 1, st: 0, bm: 0,
      shapes: [{ ty: "sh", ks: k({ i: shape.inTangents, o: shape.outTangents, v: shape.vertices, c: true }) },
        { ty: "fl", c: k(rgb(palette.fill)), o: k(100), r: 1 },
        { ty: "st", c: k(rgb(palette.stroke)), o: k(100), w: k(shape.strokeWidth), lc: 2, lj: 2 },
        { ty: "tr", ...transform }] }] };
  return zip([
    ["manifest.json", { version: "2", generator: "AsterDesk", animations: [{ id: "pointer" }] }],
    ["cua/theme.json", { schema: "cua.cursor-theme/2", id, name: "AsterDesk pointer", version: "1.0.0",
      author: "AsterDesk; outline by Cua", license: "MIT", compatibility: { profile: "cua-driver-actions-v2", semantics: 2 },
      canvas: { width: shape.canvas, height: shape.canvas, fps: 30 },
      hotspot: { x: shape.hotspot[0], y: shape.hotspot[1] },
      actions: Object.fromEntries(ACTIONS.map((action) => [action, { animation: "pointer", still_frame: 0 }])) }],
    ["a/pointer.json", animation],
  ]);
}

class CursorTheme {
  constructor() { this.palette = paletteOf(); this.pending = new Map(); }
  setPalette(value) { this.palette = paletteOf(value); }
  setDir(dir) { this.dir = path.join(dir, "cursor-themes"); }
  get id() { return `asterdesk.pointer.v1.${this.palette.fill.slice(1)}.${this.palette.stroke.slice(1)}`; }
  async prepare(binary, env) {
    if (!this.dir) throw new Error("Cursor theme storage is unavailable");
    const id = this.id, palette = this.palette;
    if (this.pending.has(id)) return this.pending.get(id);
    const pending = (async () => {
      await fs.mkdir(this.dir, { recursive: true });
      const output = path.join(this.dir, `${id}.cua-theme`);
      try { await fs.access(output); return id; } catch { /* first use of this palette */ }
      const source = path.join(this.dir, `${id}.lottie`);
      const temporary = `${output}.tmp`;
      try {
        await fs.writeFile(source, themeSource(palette, id));
        await runFile(binary, ["cursor-theme", "build", source, "--output", temporary],
          { env, windowsHide: true, timeout: 15_000, maxBuffer: 64 * 1024 });
        await fs.rename(temporary, output);
        return id;
      } finally {
        await fs.rm(source, { force: true }).catch(() => {});
        await fs.rm(temporary, { force: true }).catch(() => {});
      }
    })().finally(() => this.pending.delete(id));
    this.pending.set(id, pending);
    return pending;
  }
}

module.exports = { CursorTheme, paletteOf, themeSource };
