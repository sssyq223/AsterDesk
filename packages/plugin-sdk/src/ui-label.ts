const encoder = new TextEncoder();

export function record(value: unknown, allowed?: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    (!allowed || Object.keys(value).every(key => allowed.includes(key)));
}

function text(value: unknown): boolean {
  return typeof value === "string" && value.length <= 128 && Boolean(value.trim()) &&
    !/[\u0000-\u001f\u007f]/u.test(value) && encoder.encode(value).length <= 128;
}

export function label(value: unknown): boolean {
  return text(value) || (record(value, ["en", "zh-CN"]) && text(value.en) && text(value["zh-CN"]));
}
