// Only own, enumerable JSON data crosses the state boundary. In particular,
// never run accessors/toJSON or keep a caller-owned reference in tracked data.
function safeName(name) {
  return typeof name === "string" && name !== "__proto__" && name !== "constructor" && name !== "prototype";
}

export function checkKey(key) {
  if (!safeName(key) || !key || key.length > 256 || [...key].length > 128 || /[\p{Cc}\p{Cs}]/u.test(key)) {
    throw new TypeError("Invalid expert state key");
  }
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && [null, Object.prototype].includes(Object.getPrototypeOf(value));
}

export function copyJson(input) {
  const ancestors = new Set();
  // Stop pathological alias expansion before serialization. Rust owns the
  // exact encoded byte and total session quotas.
  let remaining = 10 * 1024 * 1024;
  function copy(value) {
    remaining -= typeof value === "string" ? value.length + 2 : 1;
    if (remaining < 0 || ancestors.size > 64) throw new RangeError("Expert JSON limit exceeded");
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return value;
    if (typeof value === "string" && !/\p{Cs}/u.test(value)) return value;
    const array = Array.isArray(value);
    if ((!array && !isRecord(value)) || ancestors.has(value)) throw new TypeError("Invalid expert JSON value");
    ancestors.add(value);
    const result = array ? [] : {};
    for (const name of Reflect.ownKeys(value)) {
      if (array && name === "length") continue;
      const prop = Object.getOwnPropertyDescriptor(value, name);
      if (!safeName(name) || /\p{Cs}/u.test(name) || !prop?.enumerable || !Object.hasOwn(prop, "value")
        || (array && name !== String(result.length))) throw new TypeError("Invalid expert JSON property");
      if (!array) remaining -= name.length + 3;
      result[name] = copy(prop.value);
    }
    if (array && result.length !== value.length) throw new TypeError("Sparse expert JSON array");
    ancestors.delete(value);
    return result;
  }
  return copy(input);
}

export function trackJson(root, beforeChange, changed) {
  const proxies = new WeakMap();
  function wrap(value) {
    if (value === null || typeof value !== "object") return value;
    if (!proxies.has(value)) proxies.set(value, new Proxy(value, handler));
    return proxies.get(value);
  }
  function checkProperty(target, name) {
    if (!safeName(name) || /\p{Cs}/u.test(name)) throw new TypeError("Invalid expert JSON property");
    if (Array.isArray(target) && name !== "length"
      && (!/^(0|[1-9]\d*)$/.test(name) || Number(name) > target.length)) {
      throw new TypeError("Invalid expert JSON array index");
    }
    beforeChange();
  }
  const handler = {
    get(target, name, receiver) {
      if (typeof name === "string" && !safeName(name)) return undefined;
      return Object.hasOwn(target, name) ? wrap(target[name]) : Reflect.get(target, name, receiver);
    },
    getOwnPropertyDescriptor(target, name) {
      const prop = Object.getOwnPropertyDescriptor(target, name);
      if (prop) prop.value = wrap(prop.value);
      return prop;
    },
    set(target, name, value) {
      checkProperty(target, name);
      if (Array.isArray(target) && name === "length" && (!Number.isInteger(value) || value > target.length)) {
        throw new TypeError("Invalid expert JSON array length");
      }
      target[name] = copyJson(value);
      changed();
      return true;
    },
    deleteProperty(target, name) {
      checkProperty(target, name);
      if (!Object.hasOwn(target, name)) return true;
      // Array methods delete an index before shrinking length. Keep the
      // intermediate form dense, matching JSON's null for a deleted slot.
      if (Array.isArray(target)) {
        if (name === "length") return false;
        target[name] = null;
      } else delete target[name];
      changed();
      return true;
    },
    defineProperty: () => false,
    setPrototypeOf: () => false,
    preventExtensions: () => false,
  };
  return wrap(root);
}
