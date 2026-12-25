import { describe, expect, it } from "vitest";
import { cloneSnapshot } from "./clone-snapshot.js";

describe("context snapshot cloning", () => {
  it("isolates containers, aliases and cycles while preserving image and text bytes", () => {
    const image = { type: "image", data: Buffer.alloc(1024 * 1024, 57).toString("base64") };
    const source = { messages: [{ content: [image, { type: "text", text: "evidence 中文" }] }], image };
    const graph = { source, cycle: {} };
    graph.cycle = graph;
    const copy = cloneSnapshot(graph);
    expect(copy).toEqual(structuredClone(graph));
    expect(copy.cycle).toBe(copy);
    expect(copy.source.messages[0].content[0]).toBe(copy.source.image);
    expect(copy.source.image).not.toBe(image);
    source.image.data = "changed";
    source.messages.push({ content: [] });
    expect(copy.source.messages).toHaveLength(1);
    expect(copy.source.image.data).toHaveLength(1398104);
  });

  it("preserves null-prototype replay records and nested argument aliases for strict comparisons", () => {
    const args = Object.assign(Object.create(null) as Record<string, string>, { path: "original" });
    const block = Object.assign(Object.create(null) as object, { type: "toolCall", arguments: args });
    const copy = cloneSnapshot({ block, args });
    expect(Object.getPrototypeOf(copy.block)).toBeNull();
    expect(Object.getPrototypeOf(copy.args)).toBeNull();
    expect(copy.block.arguments).toBe(copy.args);
    args.path = "changed";
    expect(copy.args.path).toBe("original");
  });

  it("preserves sparse arrays, undefined, special keys and native enumerable semantics", () => {
    const sparse = new Array(5);
    sparse[3] = undefined;
    const source = JSON.parse('{"__proto__":{"safe":true},"constructor":"value"}');
    Object.defineProperty(source, "hidden", { value: "omit" });
    source[Symbol("omit")] = "omit";
    source.sparse = sparse;
    source.number = NaN;
    source.bigint = 2n;
    const copy = cloneSnapshot(source);
    expect(copy).toStrictEqual(structuredClone(source));
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
  });

  it("falls back for non-data values without changing aliases or calling accessors twice", () => {
    let reads = 0;
    const shared = { value: 1 };
    const source = { shared, map: new Map([[shared, shared]]), get value() { reads++; return shared; } };
    const copy = cloneSnapshot(source);
    expect(reads).toBe(1);
    expect(copy.value).toBe(copy.shared);
    expect(copy.map.get(copy.shared)).toBe(copy.shared);
    expect(cloneSnapshot({ date: new Date(0), bytes: new Uint8Array([1, 2]) }))
      .toStrictEqual(structuredClone({ date: new Date(0), bytes: new Uint8Array([1, 2]) }));
  });

  it("keeps native rejection of callbacks, symbols and proxies", () => {
    for (const value of [{ fn: () => 1 }, { value: Symbol("value") }, new Proxy({}, {})]) {
      expect(() => cloneSnapshot(value)).toThrow();
    }
    const proxy = new Proxy([], { get() { throw new Error("proxy trap must not run"); } });
    expect(() => cloneSnapshot(proxy)).toThrow(/could not be cloned/);
  });
});
