import { afterEach, describe, expect, it, vi } from "vitest";
import { createPairingScanner, decodePairingQrPixels } from "../browser/qr-scan";

// 固定 QR fixture：由 apps/desktop 现有 qrcode@1.5.4 离线生成（未给 remote-web 增加依赖）。
// payload = asterdesk://pair?host=192.168.1.10%3A7431&token=Q7XK2M9P4T
// errorCorrectionLevel = M, version = 4, 33x33 modules。
const QR_PAYLOAD = "asterdesk://pair?host=192.168.1.10%3A7431&token=Q7XK2M9P4T";
const QR_MODULES: string[] = [
  "111111101000101011011111101111111",
  "100000100010100101110000101000001",
  "101110100101011010110011101011101",
  "101110101000111101100110101011101",
  "101110101101101000010000101011101",
  "100000101010000000001000001000001",
  "111111101010101010101010101111111",
  "000000001100111110000011100000000",
  "111010101010100011101100011111001",
  "100011010001011101100110100110100",
  "101100111010111000100101000100100",
  "100101010010010010000111100000001",
  "000010110000110010100110011000101",
  "000000010000111110011101000000011",
  "100011101011100010101010110101010",
  "101110001000000100001010100010010",
  "111000101000111000100111101100110",
  "110001001011100110010111000011000",
  "010010101101111110010111101010011",
  "011001011101101001100100001010100",
  "111101101000010101001010100110000",
  "011010000110111000100000000001000",
  "110001110101111010011101110111010",
  "000010011110000000111000001011111",
  "011110110000000111000011111110010",
  "000000001101101110001101100010010",
  "111111100000010011010101101010001",
  "100000100101110011111001100010001",
  "101110101101111111101101111110111",
  "101110100000010110110011011100000",
  "101110101101000111110010011101011",
  "100000101010000100101010000001110",
  "111111101110000111001011110110110",
];

const MODULE_PX = 8;
const QUIET_MODULES = 4;

function renderQrPixels(inverted = false): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const modules = QR_MODULES.length;
  const size = (modules + QUIET_MODULES * 2) * MODULE_PX;
  const data = new Uint8ClampedArray(size * size * 4);
  const background = inverted ? 0 : 255;
  const foreground = inverted ? 255 : 0;
  for (let index = 0; index < data.length; index += 4) {
    data[index] = background;
    data[index + 1] = background;
    data[index + 2] = background;
    data[index + 3] = 255;
  }
  for (let y = 0; y < modules; y += 1) {
    const row = QR_MODULES[y];
    for (let x = 0; x < modules; x += 1) {
      if (row[x] !== "1") continue;
      for (let py = 0; py < MODULE_PX; py += 1) {
        for (let px = 0; px < MODULE_PX; px += 1) {
          const pixelX = QUIET_MODULES * MODULE_PX + x * MODULE_PX + px;
          const pixelY = QUIET_MODULES * MODULE_PX + y * MODULE_PX + py;
          const offset = (pixelY * size + pixelX) * 4;
          data[offset] = foreground;
          data[offset + 1] = foreground;
          data[offset + 2] = foreground;
          data[offset + 3] = 255;
        }
      }
    }
  }
  return { data, width: size, height: size };
}

function renderBlankPixels(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(255);
  return data;
}

function renderNoisePixels(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 0x2f6e2b1;
  for (let index = 0; index < data.length; index += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const value = (seed >> 16) & 0xff;
    data[index] = value;
    data[index + 1] = (value * 7) & 0xff;
    data[index + 2] = 255 - value;
    data[index + 3] = 255;
  }
  return data;
}

interface FakeTrack {
  kind: string;
  stop: ReturnType<typeof vi.fn>;
}

function createFakeStream(trackCount = 2): { stream: MediaStream; tracks: FakeTrack[] } {
  const tracks: FakeTrack[] = [];
  for (let index = 0; index < trackCount; index += 1) {
    tracks.push({ kind: index === 0 ? "video" : "audio", stop: vi.fn() });
  }
  return { stream: { getTracks: () => tracks } as unknown as MediaStream, tracks };
}

function createFakeVideo(frame?: { width: number; height: number }): {
  element: HTMLVideoElement;
  attributes: Map<string, string>;
  state: { playing: boolean };
} {
  const attributes = new Map<string, string>();
  const state = { playing: false };
  const element = {
    playsInline: false,
    muted: false,
    srcObject: null as MediaStream | null,
    videoWidth: frame?.width ?? 0,
    videoHeight: frame?.height ?? 0,
    setAttribute: (name: string, value: string) => {
      attributes.set(name, value);
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    play: async () => {
      state.playing = true;
    },
    pause: () => {
      state.playing = false;
    },
  };
  return { element: element as unknown as HTMLVideoElement, attributes, state };
}

function stubCanvasWith(pixels: {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}): { drawImage: ReturnType<typeof vi.fn>; getImageData: ReturnType<typeof vi.fn> } {
  const drawImage = vi.fn();
  const getImageData = vi.fn(
    () =>
      ({
        data: pixels.data,
        width: pixels.width,
        height: pixels.height,
      }) as unknown as ImageData,
  );
  const context = { drawImage, getImageData, imageSmoothingEnabled: false };
  const canvas = { width: 0, height: 0, getContext: vi.fn(() => context) };
  vi.stubGlobal("document", { createElement: vi.fn(() => canvas) });
  return { drawImage, getImageData };
}

function stubCameraEnvironment(getUserMedia: unknown, secure = true): void {
  vi.stubGlobal("isSecureContext", secure);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
}

function createDeferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("decodePairingQrPixels", () => {
  it("解码真实二维码像素并返回原始载荷", () => {
    const { data, width, height } = renderQrPixels();
    expect(decodePairingQrPixels(data, width, height)).toBe(QR_PAYLOAD);
  });

  it("支持反色二维码", () => {
    const { data, width, height } = renderQrPixels(true);
    expect(decodePairingQrPixels(data, width, height)).toBe(QR_PAYLOAD);
  });

  it("没有二维码时返回 null", () => {
    expect(decodePairingQrPixels(renderBlankPixels(160, 160), 160, 160)).toBeNull();
    expect(decodePairingQrPixels(renderNoisePixels(240, 180), 240, 180)).toBeNull();
  });

  it("尺寸非法或像素不足时返回 null", () => {
    const { data, width, height } = renderQrPixels();
    expect(decodePairingQrPixels(data, 0, height)).toBeNull();
    expect(decodePairingQrPixels(data, width, -1)).toBeNull();
    expect(decodePairingQrPixels(data, width * 4, height)).toBeNull();
    expect(decodePairingQrPixels(new Uint8ClampedArray(0), width, height)).toBeNull();
  });
});

describe("createPairingScanner.readFile", () => {
  it("拒绝非图片文件", async () => {
    const scanner = createPairingScanner();
    const file = new File(["not an image"], "notes.txt", { type: "text/plain" });
    await expect(scanner.readFile(file)).rejects.toThrow("请选择图片文件");
  });

  it("拒绝超过 20MiB 的图片", async () => {
    const scanner = createPairingScanner();
    const file = new File(["tiny"], "huge.png", { type: "image/png" });
    Object.defineProperty(file, "size", { value: 20 * 1024 * 1024 + 1 });
    await expect(scanner.readFile(file)).rejects.toThrow("20MiB");
  });
});

describe("createPairingScanner.supportsCamera", () => {
  it("需要安全上下文与 getUserMedia", () => {
    const getUserMedia = vi.fn();
    stubCameraEnvironment(getUserMedia, true);
    expect(createPairingScanner().supportsCamera()).toBe(true);

    stubCameraEnvironment(getUserMedia, false);
    expect(createPairingScanner().supportsCamera()).toBe(false);

    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("navigator", { mediaDevices: {} });
    expect(createPairingScanner().supportsCamera()).toBe(false);
  });
});

describe("createPairingScanner.start", () => {
  it("HTTP（非安全上下文）不请求摄像头并通过 onError 报错", async () => {
    const getUserMedia = vi.fn(async () => createFakeStream().stream);
    stubCameraEnvironment(getUserMedia, false);
    const scanner = createPairingScanner();
    const onError = vi.fn();
    const { element } = createFakeVideo();

    await scanner.start(element, vi.fn(), onError);

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0][0] as Error;
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("安全上下文");
    expect(element.srcObject).toBeNull();
  });

  it("启动后置摄像头、标记 muted/playsInline 并在识别前保持低频定时器", async () => {
    vi.useFakeTimers();
    const { stream, tracks } = createFakeStream(2);
    const getUserMedia = vi.fn(async () => stream);
    stubCameraEnvironment(getUserMedia, true);
    const scanner = createPairingScanner();
    const { element, attributes, state } = createFakeVideo();
    const onResult = vi.fn();
    const onError = vi.fn();

    await scanner.start(element, onResult, onError);

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(getUserMedia).toHaveBeenCalledWith({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    expect(element.playsInline).toBe(true);
    expect(element.muted).toBe(true);
    expect(attributes.get("playsinline")).toBe("true");
    expect(element.srcObject).toBe(stream);
    expect(vi.getTimerCount()).toBe(1);
    expect(onError).not.toHaveBeenCalled();

    scanner.stop();

    expect(vi.getTimerCount()).toBe(0);
    expect(element.srcObject).toBeNull();
    expect(state.playing).toBe(false);
    expect(tracks).toHaveLength(2);
    for (const track of tracks) expect(track.stop).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
  });

  it("摄像头帧识别到二维码后只回调一次并自动停止摄像头", async () => {
    vi.useFakeTimers();
    const pixels = renderQrPixels();
    const { stream, tracks } = createFakeStream(1);
    const getUserMedia = vi.fn(async () => stream);
    stubCameraEnvironment(getUserMedia, true);
    const { drawImage, getImageData } = stubCanvasWith(pixels);
    const scanner = createPairingScanner();
    const { element } = createFakeVideo({ width: pixels.width, height: pixels.height });
    const onResult = vi.fn();
    const onError = vi.fn();

    await scanner.start(element, onResult, onError);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(300);

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith(QR_PAYLOAD);
    expect(onError).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1200);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(drawImage).toHaveBeenCalledTimes(1);
  });

  it("stop() 之后迟到的 getUserMedia 结果被立即释放，不遗留后台摄像头", async () => {
    vi.useFakeTimers();
    const { stream, tracks } = createFakeStream(2);
    const deferred = createDeferred<MediaStream>();
    const getUserMedia = vi.fn(() => deferred.promise);
    stubCameraEnvironment(getUserMedia, true);
    const scanner = createPairingScanner();
    const { element } = createFakeVideo();
    const onResult = vi.fn();
    const onError = vi.fn();

    const pending = scanner.start(element, onResult, onError);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    scanner.stop();
    deferred.resolve(stream);
    await pending;

    expect(tracks).toHaveLength(2);
    for (const track of tracks) expect(track.stop).toHaveBeenCalledTimes(1);
    expect(element.srcObject).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    expect(onResult).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("getUserMedia 被拒绝时通过 onError 上报且不残留资源", async () => {
    vi.useFakeTimers();
    const denied = Object.assign(new Error("denied"), { name: "NotAllowedError" });
    const getUserMedia = vi.fn(async () => {
      throw denied;
    });
    stubCameraEnvironment(getUserMedia, true);
    const scanner = createPairingScanner();
    const { element } = createFakeVideo();
    const onError = vi.fn();

    await scanner.start(element, vi.fn(), onError);

    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toContain("摄像头权限被拒绝");
    expect(element.srcObject).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
