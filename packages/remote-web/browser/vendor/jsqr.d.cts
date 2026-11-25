// Type declarations for ./jsqr.cjs
// Upstream: jsQR v1.4.0 (https://github.com/cozmo/jsQR), file `dist/jsQR.js`,
// vendored verbatim as ./jsqr.cjs. License: Apache-2.0 (see ./LICENSE.jsqr).
// The UMD bundle exports the `jsQR` function itself (`module.exports = factory()`).

declare function jsQR(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  providedOptions?: jsQR.Options,
): jsQR.QRCode | null;

declare namespace jsQR {
  type InversionAttempts = "dontInvert" | "onlyInvert" | "attemptBoth" | "invertFirst";

  interface Options {
    /**
     * How to treat inverted (light-on-dark) QR codes.
     * Defaults to "attemptBoth" upstream.
     */
    inversionAttempts?: InversionAttempts;
  }

  interface Point {
    x: number;
    y: number;
  }

  interface QRCodeLocation {
    topRightCorner: Point;
    topLeftCorner: Point;
    bottomRightCorner: Point;
    bottomLeftCorner: Point;
    topRightFinderPattern: Point;
    topLeftFinderPattern: Point;
    bottomLeftFinderPattern: Point;
    bottomRightAlignmentPattern?: Point;
  }

  /** 解码后的分段（对应上游 decoder/decodeData 的 Chunks；type 为内部 Mode 枚举值）。 */
  interface TextChunk {
    type: number;
    text: string;
  }

  interface ByteChunk {
    type: number;
    bytes: number[];
  }

  interface ECIChunk {
    type: number;
    assignmentNumber: number;
  }

  type Chunks = Array<TextChunk | ByteChunk | ECIChunk>;

  interface QRCode {
    /** Raw bytes of the decoded payload. */
    binaryData: number[];
    /** Decoded payload as a string (byte data decoded as UTF-8). */
    data: string;
    chunks: Chunks;
    /** QR version (1..40). */
    version: number;
    location: QRCodeLocation;
  }
}

export = jsQR;
