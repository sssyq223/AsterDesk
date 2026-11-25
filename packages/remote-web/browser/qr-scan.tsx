/**
 * 本地配对二维码识别：像素解码、图片读取和相机生命周期管理。
 *
 * 解码内核：jsQR v1.4.0，原始来源 https://github.com/cozmo/jsQR/blob/v1.4.0/dist/jsQR.js。
 * `./vendor/jsqr.cjs` 保留原始 UMD 内容，许可为 Apache-2.0，见 `./vendor/LICENSE.jsqr`。
 *
 * 对外契约：
 * - `decodePairingQrPixels(data, width, height)`：纯函数，RGBA 像素 -> 载荷或 null。
 * - `createPairingScanner()`：图片解码 + 摄像头扫码；`start` 的错误统一走 `onError`
 *   （Promise 仅在启动流程结束时 resolve，不 reject），主动 `stop()` 造成的中止不报错。
 *
 * 摄像头安全约束：
 * - 仅安全上下文（HTTPS / localhost）+ `navigator.mediaDevices.getUserMedia` 才支持。
 * - `stop()` 停止全部 track 与定时器，并使 generation 自增；`stop()` 之后才到达的
 *   getUserMedia 授权结果会被立即释放，不会遗留后台摄像头。
 */
import jsQR from "./vendor/jsqr.cjs";

/** 图片扫码允许的最大文件体积。 */
export const PAIRING_QR_MAX_FILE_BYTES = 20 * 1024 * 1024;

/** 图片与摄像头帧的最长边上限（保持宽高比）。 */
const MAX_SCAN_EDGE = 1600;

/** 摄像头扫码间隔（低频，避免持续占用主线程）。 */
const CAMERA_SCAN_INTERVAL_MS = 300;

const IMAGE_FILE_EXTENSION = /\.(png|jpe?g|jfif|gif|webp|bmp|avif|heic|heif)$/i;

export interface PairingScanner {
  /** 当前环境是否具备实时摄像头扫码能力（安全上下文 + getUserMedia）。 */
  supportsCamera(): boolean;
  /** 本地图片解码：不解码成功即抛中文错误。 */
  readFile(file: File): Promise<string>;
  /** 启动后置摄像头低频扫码；识别一次即自动停止。失败通过 onError 上报。 */
  start(
    video: HTMLVideoElement,
    onResult: (value: string) => void,
    onError: (error: Error) => void,
  ): Promise<void>;
  /** 停止摄像头（释放全部 track）并清理定时器。 */
  stop(): void;
}

interface ScanSession {
  token: number;
  video: HTMLVideoElement;
  onResult: (value: string) => void;
  onError: (error: Error) => void;
  stream: MediaStream | null;
  timer: ReturnType<typeof setInterval> | null;
  canvas: HTMLCanvasElement | null;
  busy: boolean;
}

/**
 * 解码一段 RGBA 像素（`data.length >= width * height * 4`）。
 * 找不到二维码或输入非法时返回 null，不抛异常。
 */
export function decodePairingQrPixels(
  data: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  if (!data || typeof width !== "number" || typeof height !== "number") return null;
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width <= 0 || height <= 0) return null;
  if (data.length < width * height * 4) return null;
  try {
    const result = jsQR(data, width, height, { inversionAttempts: "attemptBoth" });
    if (!result || typeof result.data !== "string") return null;
    const value = result.data.trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function createPairingScanner(): PairingScanner {
  let generation = 0;
  let session: ScanSession | null = null;

  function isCurrent(target: ScanSession): boolean {
    return session === target && target.token === generation;
  }

  function releaseStream(target: MediaStream | null): void {
    if (!target) return;
    let tracks: MediaStreamTrack[] = [];
    try {
      tracks = target.getTracks();
    } catch {
      tracks = [];
    }
    for (const track of tracks) {
      try {
        track.stop();
      } catch {
        // 单个 track 停止失败不影响其余资源释放
      }
    }
  }

  /** 释放会话资源，不修改 generation。 */
  function disposeSession(target: ScanSession): void {
    if (target.timer !== null) {
      clearInterval(target.timer);
      target.timer = null;
    }
    if (session === target) session = null;
    const active = target.stream;
    target.stream = null;
    const element = target.video;
    try {
      element.pause();
    } catch {
      // 元素可能已从文档移除
    }
    try {
      if (active === null || element.srcObject === active) element.srcObject = null;
    } catch {
      // 某些实现下 srcObject 只读
    }
    target.canvas = null;
    target.busy = false;
    releaseStream(active);
  }

  function stop(): void {
    generation += 1;
    const active = session;
    if (active) disposeSession(active);
  }

  function scanFrame(target: ScanSession): void {
    if (!isCurrent(target) || target.busy) return;
    const element = target.video;
    const width = element.videoWidth;
    const height = element.videoHeight;
    if (!width || !height) return;
    target.busy = true;
    try {
      const scale = Math.min(1, MAX_SCAN_EDGE / Math.max(width, height));
      const targetWidth = Math.max(1, Math.round(width * scale));
      const targetHeight = Math.max(1, Math.round(height * scale));
      const context = ensureScanContext(target, targetWidth, targetHeight);
      context.drawImage(element, 0, 0, targetWidth, targetHeight);
      const frame = context.getImageData(0, 0, targetWidth, targetHeight);
      const value = decodePairingQrPixels(frame.data, targetWidth, targetHeight);
      if (value === null) return;
      const handleResult = target.onResult;
      stop();
      handleResult(value);
    } catch (error) {
      if (isCurrent(target)) {
        const handleError = target.onError;
        disposeSession(target);
        handleError(toError(error));
      }
    } finally {
      target.busy = false;
    }
  }

  function ensureScanContext(
    target: ScanSession,
    width: number,
    height: number,
  ): CanvasRenderingContext2D {
    let canvas = target.canvas;
    if (!canvas) {
      canvas = document.createElement("canvas");
      target.canvas = canvas;
    }
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("当前浏览器无法创建画布，请改用图片方式扫描");
    return context;
  }

  async function start(
    video: HTMLVideoElement,
    onResult: (value: string) => void,
    onError: (error: Error) => void,
  ): Promise<void> {
    // 作废旧会话（generation 自增）并释放旧摄像头。
    stop();
    const current: ScanSession = {
      token: generation,
      video,
      onResult,
      onError,
      stream: null,
      timer: null,
      canvas: null,
      busy: false,
    };
    session = current;

    const supportError = cameraSupportError();
    if (supportError) {
      if (isCurrent(current)) {
        disposeSession(current);
        current.onError(supportError);
      }
      return;
    }

    let acquired: MediaStream | null = null;
    try {
      acquired = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
    } catch (error) {
      if (isCurrent(current)) {
        disposeSession(current);
        current.onError(describeCameraError(error));
      }
      return;
    }

    // stop() 可能在等待授权期间发生：迟到的授权结果必须立即释放。
    if (!isCurrent(current)) {
      releaseStream(acquired);
      return;
    }
    current.stream = acquired;

    try {
      video.playsInline = true;
      video.muted = true;
      video.setAttribute("playsinline", "true");
      video.setAttribute("muted", "true");
      video.srcObject = acquired;
      await video.play();
    } catch (error) {
      if (isCurrent(current)) {
        disposeSession(current);
        current.onError(describeCameraError(error));
      } else {
        releaseStream(acquired);
      }
      return;
    }

    if (!isCurrent(current)) {
      releaseStream(acquired);
      return;
    }

    current.timer = setInterval(() => {
      scanFrame(current);
    }, CAMERA_SCAN_INTERVAL_MS);
  }

  async function readFile(file: File): Promise<string> {
    if (!file || typeof file.size !== "number") throw new Error("未选择二维码图片");
    if (!isImageFile(file)) throw new Error("请选择图片文件（PNG、JPEG、WebP 等）");
    if (file.size > PAIRING_QR_MAX_FILE_BYTES) throw new Error("图片过大，请选择 20MiB 以内的图片");
    if (file.size === 0) throw new Error("图片内容为空，请重新选择二维码图片");

    let source: ImageBitmap | HTMLImageElement | null = null;
    let objectUrl: string | null = null;
    try {
      const loaded = await loadImageSource(file);
      source = loaded.source;
      objectUrl = loaded.objectUrl;
      const pixels = drawImageToPixels(source);
      const value = decodePairingQrPixels(pixels.data, pixels.width, pixels.height);
      if (value === null) throw new Error("图片中未识别到二维码，请换一张更清晰的图片");
      return value;
    } finally {
      if (source && typeof (source as ImageBitmap).close === "function") {
        try {
          (source as ImageBitmap).close();
        } catch {
          // 忽略释放失败
        }
      }
      if (objectUrl !== null) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // 忽略释放失败
        }
      }
    }
  }

  function supportsCamera(): boolean {
    return cameraSupportError() === null;
  }

  return { supportsCamera, readFile, start, stop };
}

function isImageFile(file: File): boolean {
  const type = typeof file.type === "string" ? file.type.trim().toLowerCase() : "";
  if (type.length > 0) return type.startsWith("image/");
  const name = typeof file.name === "string" ? file.name : "";
  return IMAGE_FILE_EXTENSION.test(name);
}

async function loadImageSource(
  file: File,
): Promise<{ source: ImageBitmap | HTMLImageElement; objectUrl: string | null }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { source: bitmap, objectUrl: null };
    } catch {
      // 部分浏览器无法直接解码该图片，回退到 <img> + ObjectURL
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("无法读取该图片，请换一张二维码图片"));
      image.src = objectUrl;
    });
    return { source: image, objectUrl };
  } catch (error) {
    URL.revokeObjectURL(objectUrl);
    throw error;
  }
}

function drawImageToPixels(source: ImageBitmap | HTMLImageElement): {
  data: Uint8ClampedArray;
  width: number;
  height: number;
} {
  const naturalWidth = Math.round((source as HTMLImageElement).naturalWidth || source.width || 0);
  const naturalHeight = Math.round((source as HTMLImageElement).naturalHeight || source.height || 0);
  if (naturalWidth <= 0 || naturalHeight <= 0) {
    throw new Error("无法读取图片尺寸，请换一张二维码图片");
  }
  const scale = Math.min(1, MAX_SCAN_EDGE / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("当前浏览器无法解析图片，请改用摄像头扫描");
  context.imageSmoothingEnabled = true;
  context.drawImage(source, 0, 0, width, height);
  const frame = context.getImageData(0, 0, width, height);
  return { data: frame.data, width, height };
}

function cameraSupportError(): Error | null {
  const secure = typeof isSecureContext === "undefined" ? false : isSecureContext === true;
  if (!secure) {
    return new Error("当前页面不是安全上下文（需要 HTTPS 或 localhost），浏览器已禁用摄像头，请改用图片扫描");
  }
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  if (!media || typeof media.getUserMedia !== "function") {
    return new Error("当前浏览器不支持摄像头扫码，请改用图片扫描");
  }
  return null;
}

function describeCameraError(error: unknown): Error {
  const name =
    error && typeof error === "object" && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return new Error("摄像头权限被拒绝，请在浏览器设置中允许访问，或改用图片扫描");
  }
  if (name === "SecurityError") {
    return new Error("当前页面不是安全上下文（需要 HTTPS 或 localhost），浏览器已禁用摄像头，请改用图片扫描");
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError" || name === "OverconstrainedError") {
    return new Error("未找到可用的后置摄像头，请改用图片扫描");
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return new Error("摄像头被其他应用占用，请关闭后重试");
  }
  return toError(error);
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  const message = typeof error === "string" && error.trim().length > 0 ? error : "扫码失败，请重试";
  return new Error(message);
}
