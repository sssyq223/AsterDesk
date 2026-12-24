import { describe, expect, it } from "vitest";
import { validateViewImage } from "./view-image-validation.js";

describe("validateViewImage", () => {
  // Signature fragments exercise format detection, not complete image decoding.
  const fixtures = [
    ["pixel.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), "image/png"],
    ["photo.jpg", Buffer.from([255, 216, 255, 224]), "image/jpeg"],
    ["photo.JPEG", Buffer.from([255, 216, 255, 225]), "image/jpeg"],
    ["image.webp", Buffer.from("RIFF\x04\x00\x00\x00WEBP", "binary"), "image/webp"],
    ["image.gif", Buffer.from("GIF87a"), "image/gif"],
    ["image.GIF", Buffer.from("GIF89a"), "image/gif"],
  ] as const;

  it.each(fixtures)("identifies supported signature %s", (path, bytes, mime) => {
    expect(validateViewImage(path, bytes)).toBe(mime);
  });

  it.each(fixtures)("rejects HTML renamed to %s", (path) => {
    expect(() => validateViewImage(path, Buffer.from("<!doctype html>"))).toThrow("file signature");
  });

  it.each(["preview.html", "vector.svg", "photo.bmp", "__proto__"])("rejects unsupported extension %s", (path) => {
    expect(() => validateViewImage(path, fixtures[0][1])).toThrow("supports PNG, JPEG, WebP and GIF");
  });

  // User screenshots are stored as content-addressed blobs under
  // attachments/<sha256> without an extension; their signature is authoritative.
  it.each(fixtures)("identifies extensionless attachment blob %s by signature", (_path, bytes, mime) => {
    const name = `${"0".repeat(60)}${mime.length.toString(16).padStart(4, "0")}`;
    expect(validateViewImage(`attachments/${name}`, bytes)).toBe(mime);
  });

  it("rejects extensionless bytes that are not a supported image", () => {
    const blob = `attachments/${"b".repeat(64)}`;
    expect(() => validateViewImage(blob, Buffer.from("<!doctype html>"))).toThrow(
      "supports PNG, JPEG, WebP and GIF",
    );
    expect(() => validateViewImage(blob, Buffer.alloc(0))).toThrow("supports PNG, JPEG, WebP and GIF");
  });

  it("rejects extensionless files outside the stored attachment layout", () => {
    expect(() => validateViewImage("no-extension", fixtures[0][1])).toThrow("supports PNG, JPEG, WebP and GIF");
    expect(() => validateViewImage(`attachments/${"g".repeat(64)}`, fixtures[0][1])).toThrow(
      "supports PNG, JPEG, WebP and GIF",
    );
  });

  it.each(fixtures)("rejects an empty or truncated signature for %s", (path, bytes) => {
    expect(() => validateViewImage(path, Buffer.alloc(0))).toThrow("file signature");
    const signatureLength = path.toLowerCase().endsWith(".jpg") || path.toLowerCase().endsWith(".jpeg") ? 3 : bytes.length;
    expect(() => validateViewImage(path, bytes.subarray(0, signatureLength - 1))).toThrow("file signature");
  });

  it.each([fixtures[3], fixtures[4], fixtures[5]])("rejects high-bit lookalikes for %s", (path, bytes) => {
    const disguised = Buffer.from(bytes);
    disguised[0] |= 0x80;
    expect(() => validateViewImage(path, disguised)).toThrow("file signature");
  });

  it("rejects a filename that disagrees with its actual format", () => {
    expect(() => validateViewImage("image.png", fixtures[1][1])).toThrow("file signature");
  });
});
