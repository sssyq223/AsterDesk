"use strict";

// Classify the pixels, not their cause. A nearly uniform image needs a warning
// before an agent reasons from it. Engine names are context, not evidence of
// occlusion, the capture backend, or an application's rendering failure.

const zlib = require("node:zlib");
const fs = require("node:fs");
const path = require("node:path");

// A 32x32 grid over the frame -- 1024 samples, so "how much of this frame is one
// colour" resolves in 0.1% steps. 144 samples were too coarse for the gap this has
// to tell apart (0.915 real content vs 0.986 never-painted).
const SAMPLE_GRID = 32;
const NEAR_WHITE_MIN = 247;
const NEAR_BLACK_MAX = 8;
const UNIFORM_SPREAD = 3;
// How much of a frame may be one colour and still count as having content. See the
// note above `sample()` for where these numbers come from.
const BLANK_DOMINANT_SHARE = 0.98;
const MAX_DECODE_PIXELS = 40 * 1000 * 1000;

const CHANNELS = { 0: 1, 2: 3, 4: 2, 6: 4 };

function signatureOk(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!buf || buf.length < 8) return false;
  for (let i = 0; i < 8; i += 1) if (buf[i] !== sig[i]) return false;
  return true;
}

function readChunks(buf) {
  if (!signatureOk(buf)) return null;
  let pos = 8;
  let ihdr = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const length = buf.readUInt32BE(pos);
    if (length < 0 || pos + 12 + length > buf.length) break;
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + length);
    if (type === "IHDR") {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + length;
  }
  if (!ihdr || !idat.length) return null;
  return { ihdr, idat };
}

function unfilter(raw, width, height, bpp) {
  const stride = width * bpp;
  const expected = (stride + 1) * height;
  if (raw.length < expected) return null;
  const out = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const from = y * (stride + 1) + 1;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      const v = raw[from + x];
      let value;
      switch (filter) {
        case 0: value = v; break;
        case 1: value = v + a; break;
        case 2: value = v + b; break;
        case 3: value = v + ((a + b) >> 1); break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          value = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: return null;
      }
      cur[x] = value & 255;
    }
    prev = cur;
  }
  return out;
}

// Returns { width, height, pixels, bpp } for the PNG shapes a desktop capture
// actually produces, or null when the encoding is one we will not guess at
// (16-bit, palette, interlaced). null means "unknown", never "blank".
function decodePng(buffer) {
  const chunks = readChunks(buffer);
  if (!chunks) return null;
  const { width, height, bitDepth, colorType, interlace } = chunks.ihdr;
  if (interlace !== 0) return null;
  if (bitDepth !== 8) return null;
  const bpp = CHANNELS[colorType];
  if (!bpp) return null;
  if (!width || !height) return null;
  if (width * height > MAX_DECODE_PIXELS) return null;
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(chunks.idat), { maxOutputLength: (width * bpp + 1) * height * 2 });
  } catch {
    return null;
  }
  const pixels = unfilter(raw, width, height, bpp);
  if (!pixels) return null;
  return { width, height, pixels, bpp };
}

function toBuffer(image) {
  const data = String((image && image.data) || "");
  if (!data) return null;
  const comma = data.indexOf(",");
  const body = data.startsWith("data:") && comma >= 0 ? data.slice(comma + 1) : data;
  try {
    return Buffer.from(body, "base64");
  } catch {
    return null;
  }
}

// Uniformity, not brightness, is the signal. A legitimately white settings page
// still has text, borders and icons in it; a surface that never painted does
// not. The question is how much of the frame is one colour -- not whether any
// sample differs from another.
//
// A differing corner alone does not establish usable content. The existing
// threshold comes from earlier capture samples, not a guarantee about every
// application: genuinely empty pages can also trigger this conservative filter.
function sample(frame) {
  const { width, height, pixels, bpp } = frame;
  const cols = Math.min(SAMPLE_GRID, width);
  const rows = Math.min(SAMPLE_GRID, height);
  let lo = 255;
  let hi = 0;
  let whiteCount = 0;
  let blackCount = 0;
  let count = 0;
  // Colours are grouped to 5 bits per channel so anti-aliasing and dithering do
  // not split one painted surface into hundreds of "different" colours.
  const buckets = new Map();
  for (let ry = 0; ry < rows; ry += 1) {
    const y = Math.min(height - 1, Math.floor(((ry + 0.5) * height) / rows));
    for (let rx = 0; rx < cols; rx += 1) {
      const x = Math.min(width - 1, Math.floor(((rx + 0.5) * width) / cols));
      const at = (y * width + x) * bpp;
      const r = pixels[at];
      const g = pixels[at + 1] ?? r;
      const b = pixels[at + 2] ?? r;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      lo = Math.min(lo, min);
      hi = Math.max(hi, max);
      if (min >= NEAR_WHITE_MIN) whiteCount += 1;
      if (max <= NEAR_BLACK_MAX) blackCount += 1;
      const key = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      const seen = buckets.get(key);
      if (seen) seen.n += 1;
      else buckets.set(key, { n: 1, r, g, b });
      count += 1;
    }
  }
  let dominant = { n: 0, r: 255, g: 255, b: 255 };
  for (const bucket of buckets.values()) if (bucket.n > dominant.n) dominant = bucket;
  return {
    samples: count,
    spread: hi - lo,
    allWhite: whiteCount === count,
    allBlack: blackCount === count,
    dominantShare: count ? dominant.n / count : 0,
  };
}

function inspectPng(buffer) {
  const frame = decodePng(buffer);
  if (!frame) return { decoded: false, width: 0, height: 0, blank: false, reason: null };
  const stats = sample(frame);
  // Flag both uniform frames and nearly uniform frames with a painted corner.
  const uniform = stats.spread <= UNIFORM_SPREAD;
  let reason = null;
  if (stats.allWhite) reason = "uniform_white";
  else if (stats.allBlack) reason = "uniform_black";
  else if (uniform) reason = "uniform_color";
  else if (stats.dominantShare >= BLANK_DOMINANT_SHARE) reason = "uniform_color";
  return {
    decoded: true,
    width: frame.width,
    height: frame.height,
    blank: Boolean(reason),
    reason,
    spread: stats.spread,
    dominant_share: stats.dominantShare,
  };
}

// Resolve the app's engine without spending a probe: classify() only stats
// files next to the executable, and the catalog is a read-only cache.
function engineOf(candidates) {
  let classify = null;
  try {
    classify = require("./chromium-app").classify;
  } catch {
    return { chromium: null, engine: null, exe: "" };
  }
  const seen = new Set();
  for (const candidate of candidates) {
    const text = String(candidate || "").trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    let exe = text;
    if (!exe.toLowerCase().endsWith(".exe")) continue;
    if (!path.isAbsolute(exe) || !fs.existsSync(exe)) {
      // A bare name like "cloudmusic.exe": let the installed-app catalog map it
      // to a path, but never spawn anything to find out.
      let hit = null;
      try {
        const catalog = require("./app-catalog");
        const entries = catalog.peekCatalog();
        hit = catalog.matchCatalog(exe, Array.isArray(entries) ? entries : entries && entries.entries) || [];
      } catch {
        hit = [];
      }
      const resolved = Array.isArray(hit) ? hit.find((item) => item && item.path) : null;
      if (!resolved) continue;
      exe = resolved.path;
    }
    const verdict = classify(exe);
    if (verdict && verdict.engine) return { chromium: true, engine: verdict.engine, exe };
    if (verdict && verdict.chromium === false) return { chromium: false, engine: null, exe };
  }
  return { chromium: null, engine: null, exe: "" };
}

const COMPOSITED = "blank_capture";

// The whole point: turn a nameless blank frame into one of a few named
// situations that have different next moves. `retry_helps` is the field that
// stops the agent from sleeping and re-capturing forever.
function assessCapture(image, options = {}) {
  const engine = options.engine || engineOf(options.candidates || []);
  const base = { engine: engine.engine || null, chromium: engine.chromium };
  if (!image || !image.data) {
    return {
      verdict: "missing",
      reason: "no_image_returned",
      trustworthy: false,
      retry_helps: true,
      next: "retry_capture",
      hint: "The driver returned no image at all. Act from the accessibility tree instead of pixels.",
      ...base,
    };
  }
  const buffer = toBuffer(image);
  if (!buffer) {
    return {
      verdict: "unknown",
      reason: "undecodable_image",
      trustworthy: null,
      retry_helps: true,
      next: "retry_capture",
      ...base,
    };
  }
  const png = inspectPng(buffer);
  if (!png.decoded) {
    return {
      verdict: "unknown",
      reason: "undecodable_image",
      trustworthy: null,
      retry_helps: true,
      next: "retry_capture",
      bytes: buffer.length,
      ...base,
    };
  }
  if (!png.blank) {
    return { verdict: "ok", reason: null, trustworthy: true, retry_helps: false, width: png.width, height: png.height, spread: png.spread, ...base };
  }
  // Uniform pixels establish neither occlusion nor the driver's capture backend.
  // This is a conservative image-quality heuristic, not a diagnosis: even a
  // genuine empty page can look this way. Preserve foreground as an observed fact.
  if (options.foreground === true) {
    return {
      verdict: "blank",
      reason: "blank_while_foreground",
      detail: "The foreground window produced a uniform frame; the cause is unverified.",
      trustworthy: false,
      retry_helps: false,
      next: "use_tree_or_protocol",
      png_reason: png.reason,
      width: png.width,
      height: png.height,
      hint: "Foreground window captured blank. Use the accessibility tree or inspect the capture backend; do not infer occlusion.",
      ...base,
    };
  }
  return {
    verdict: "blank",
    reason: "blank_capture",
    detail: "The frame is uniform. Occlusion, backend failure, and genuinely empty content cannot be distinguished from these pixels alone.",
    trustworthy: false,
    retry_helps: false,
    next: "use_tree_or_protocol",
    png_reason: png.reason,
    width: png.width,
    height: png.height,
    hint: "Use the accessibility tree or inspect the capture backend; a foreground retry is not justified by a uniform frame alone.",
    ...base,
  };
}

// One line for the text channel. Models read prose more reliably than nested
// JSON, so the verdict has to exist in both.
function captureNote(health) {
  if (!health || health.verdict === "ok") return null;
  if (health.verdict === "missing") return "capture=missing(no image returned) -- do not infer state from pixels";
  const engine = health.engine ? `(${health.engine})` : "";
  const retry = health.retry_helps ? "retry may help" : "avoid blind retries; cause unverified";
  return `capture=blank reason=${health.reason}${engine} -- image NOT trustworthy, ${retry}; next=${health.next}`;
}

module.exports = { assessCapture, inspectPng, engineOf, captureNote, COMPOSITED, OCCLUDED: COMPOSITED };
