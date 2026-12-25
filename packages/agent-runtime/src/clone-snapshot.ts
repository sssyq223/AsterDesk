import { types } from "node:util";

/**
 * Isolate mutable snapshot containers without serializing immutable strings.
 * Native structuredClone copies large Base64/text strings into a second heap
 * allocation, even when all a snapshot needs is protection from later edits.
 * Non-data objects/accessors use the native clone for compatibility. Inspect
 * descriptors without invoking getters, so falling back cannot execute one twice.
 */
export function cloneSnapshot<T>(input: T): T {
  const seen = new Map<object, object>();
  const pending: Array<{ source: object; target: object }> = [];
  const shell = (source: object): object => {
    const known = seen.get(source);
    if (known) return known;
    const target: object = !types.isProxy(source) && Array.isArray(source) ? new Array(source.length) : {};
    seen.set(source, target);
    pending.push({ source, target });
    return target;
  };
  if (input === null || typeof input !== "object") return structuredClone(input);
  const output = shell(input);
  while (pending.length) {
    const { source, target } = pending.pop()!;
    if (types.isProxy(source)) return structuredClone(input);
    const prototype = Object.getPrototypeOf(source);
    if (!Array.isArray(source) && prototype !== Object.prototype && prototype !== null) {
      return structuredClone(input);
    }
    // Restored provider replay uses null-prototype records. Preserve their shape
    // so strict request-prefix checks do not mistake a clone for a history edit.
    if (prototype === null) Object.setPrototypeOf(target, null);
    for (const key of Object.keys(source)) {
      const descriptor = Object.getOwnPropertyDescriptor(source, key)!;
      if (!("value" in descriptor)) return structuredClone(input);
      const value: unknown = descriptor.value;
      if (typeof value === "function" || typeof value === "symbol") return structuredClone(input);
      Object.defineProperty(target, key, {
        value: value !== null && typeof value === "object" ? shell(value) : value,
        enumerable: true, writable: true, configurable: true,
      });
    }
  }
  return output as T;
}
