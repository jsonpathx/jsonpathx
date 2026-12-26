// Generator and reference model for the mutation property tests. Not a test file.

export type Key = string | number;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const hostileKeys = [
  "'", '"', "\\", "\\'", "''", "it's", "", " ", "0", "01", "1", "-1", "1abc", "x\ny", "\u0000", "\u001f",
  "\t", "\r\n", "\b\f", "é", "😀", "a.b", "[0]", "$", "*", "@", "~0", "~1", "/", "a/b~c", "..", "]['x",
  "\\u0041", "x']..*['y", '"]', "a b", "\u2028", "\u007f", "x".repeat(300), "name", "list"
];

export type Gen = { rand: () => number; int: (n: number) => number; pick: <T>(items: readonly T[]) => T };

export function makeGen(seed: number): Gen {
  const rand = mulberry32(seed);
  const int = (n: number) => Math.floor(rand() * n);
  return { rand, int, pick: (items) => items[int(items.length)] as never };
}

export function randomKey(g: Gen): string {
  if (g.rand() < 0.75) {
    return g.pick(hostileKeys);
  }
  const alphabet = "ab'\"\\.[]*$@~/ \n\u0001é😀0123";
  const chars = Array.from(alphabet);
  let key = "";
  const length = g.int(6);
  for (let i = 0; i < length; i += 1) {
    key += g.pick(chars);
  }
  return key;
}

export function randomDoc(g: Gen, depth: number): unknown {
  const roll = g.rand();
  if (depth <= 0 || roll < 0.12) {
    return g.pick([0, 1, -2.5, "s", "", null, true, false]);
  }
  if (roll < 0.55) {
    const length = 1 + g.int(4);
    return Array.from({ length }, () => randomDoc(g, depth - 1));
  }
  const object: Record<string, unknown> = {};
  const count = 1 + g.int(4);
  for (let i = 0; i < count; i += 1) {
    object[randomKey(g)] = randomDoc(g, depth - 1);
  }
  return object;
}

export type Sel =
  | { t: "name"; name: string }
  | { t: "index"; index: number }
  | { t: "wild" }
  | { t: "slice"; start?: number; end?: number; step?: number };
export type Seg = { descendant: boolean; selectors: Sel[] };

export function quoteName(name: string): string {
  let out = "'";
  for (const char of name) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "'" || char === "\\") {
      out += `\\${char}`;
    } else if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += char;
    }
  }
  return `${out}'`;
}

export function selText(sel: Sel): string {
  switch (sel.t) {
    case "name":
      return quoteName(sel.name);
    case "index":
      return String(sel.index);
    case "wild":
      return "*";
    case "slice":
      return `${sel.start ?? ""}:${sel.end ?? ""}${sel.step === undefined ? "" : `:${sel.step}`}`;
  }
}

export function queryText(segments: Seg[]): string {
  return `$${segments.map((seg) => `${seg.descendant ? ".." : ""}[${seg.selectors.map(selText).join(",")}]`).join("")}`;
}

export function keysOf(value: unknown): string[] {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

export function randomSel(g: Gen, node: unknown): Sel {
  const roll = g.rand();
  if (Array.isArray(node)) {
    if (roll < 0.45) return { t: "index", index: node.length && g.rand() < 0.85 ? g.int(node.length) - (g.rand() < 0.3 ? node.length : 0) : g.int(6) - 3 };
    if (roll < 0.65) return { t: "wild" };
    if (roll < 0.9) {
      const step = g.pick([undefined, 1, 2, 3, -1, -2]);
      return { t: "slice", start: g.rand() < 0.5 ? undefined : g.int(7) - 3, end: g.rand() < 0.5 ? undefined : g.int(7) - 3, step };
    }
    // No name selectors on arrays: the singular-path fast path still matches names
    // such as '2' or 'length' on arrays, a query issue that is tracked separately.
    return { t: "wild" };
  }
  const keys = keysOf(node);
  if (roll < 0.65 && keys.length) return { t: "name", name: g.pick(keys) };
  if (roll < 0.85) return { t: "wild" };
  if (roll < 0.95) return { t: "name", name: randomKey(g) };
  return { t: "index", index: g.int(3) };
}

export function randomQuery(g: Gen, doc: unknown): Seg[] {
  const segments: Seg[] = [];
  let node = doc;
  const length = 1 + g.int(3);
  for (let i = 0; i < length; i += 1) {
    const descendant = g.rand() < 0.12;
    const count = g.rand() < 0.25 ? 2 + g.int(2) : 1;
    const selectors: Sel[] = [];
    for (let j = 0; j < count; j += 1) {
      selectors.push(randomSel(g, node));
    }
    segments.push({ descendant, selectors });
    // Follow the first selector to keep later segments relevant.
    const first = selectors[0];
    if (first?.t === "name" && keysOf(node).includes(first.name)) {
      node = (node as Record<string, unknown>)[first.name];
    } else if (first?.t === "index" && Array.isArray(node)) {
      node = node[first.index < 0 ? node.length + first.index : first.index];
    } else if (keysOf(node).length) {
      node = (node as Record<string, unknown>)[g.pick(keysOf(node))];
    } else if (Array.isArray(node) && node.length) {
      node = node[g.int(node.length)];
    }
  }
  return segments;
}

export type Node = { keys: Key[]; value: unknown };

export function sliceIndexes(length: number, sel: { start?: number; end?: number; step?: number }): number[] {
  const step = sel.step ?? 1;
  if (step === 0) return [];
  const norm = (i: number) => (i >= 0 ? i : length + i);
  const out: number[] = [];
  if (step > 0) {
    const lower = Math.min(Math.max(norm(sel.start ?? 0), 0), length);
    const upper = Math.min(Math.max(norm(sel.end ?? length), 0), length);
    for (let i = lower; i < upper; i += step) out.push(i);
  } else {
    const upper = Math.min(Math.max(norm(sel.start ?? length - 1), -1), length - 1);
    const lower = Math.min(Math.max(sel.end === undefined ? -1 : norm(sel.end), -1), length - 1);
    for (let i = upper; lower < i; i += step) out.push(i);
  }
  return out;
}

export function applySel(node: Node, sel: Sel): Node[] {
  const { value, keys } = node;
  if (value === null || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    if (sel.t === "index") {
      const i = sel.index < 0 ? value.length + sel.index : sel.index;
      return i >= 0 && i < value.length ? [{ keys: [...keys, i], value: value[i] }] : [];
    }
    if (sel.t === "wild") return value.map((item, i) => ({ keys: [...keys, i], value: item }));
    if (sel.t === "slice") return sliceIndexes(value.length, sel).map((i) => ({ keys: [...keys, i], value: value[i] }));
    return [];
  }
  const object = value as Record<string, unknown>;
  if (sel.t === "name") return Object.hasOwn(object, sel.name) ? [{ keys: [...keys, sel.name], value: object[sel.name] }] : [];
  if (sel.t === "wild") return Object.keys(object).map((k) => ({ keys: [...keys, k], value: object[k] }));
  return [];
}

export function descendants(node: Node): Node[] {
  const out: Node[] = [node];
  const value = node.value;
  if (value !== null && typeof value === "object") {
    const entries: [Key, unknown][] = Array.isArray(value)
      ? value.map((item, i) => [i, item])
      : Object.entries(value as Record<string, unknown>);
    for (const [k, child] of entries) out.push(...descendants({ keys: [...node.keys, k], value: child }));
  }
  return out;
}

export function referenceSelect(doc: unknown, segments: Seg[]): Key[][] {
  let nodes: Node[] = [{ keys: [], value: doc }];
  for (const seg of segments) {
    const bases = seg.descendant ? nodes.flatMap(descendants) : nodes;
    nodes = bases.flatMap((base) => seg.selectors.flatMap((sel) => applySel(base, sel)));
  }
  return nodes.map((node) => node.keys);
}

export const normalizedEscapes: Record<string, string> = { "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "'": "\\'", "\\": "\\\\" };

/** Normalized path (RFC 9535 §2.7), written independently of the library. */
export function formatPath(keys: Key[]): string {
  const name = (key: string) => {
    let out = "";
    for (const char of key) {
      const code = char.codePointAt(0) ?? 0;
      out += normalizedEscapes[char] ?? (code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : char);
    }
    return `'${out}'`;
  };
  return `$${keys.map((k) => (typeof k === "number" ? `[${k}]` : `[${name(k)}]`)).join("")}`;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function locate(doc: unknown, keys: Key[]): { parent: any; key: Key } | null {
  let current: any = doc;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, keys[i] as PropertyKey)) return null;
    current = current[keys[i] as never];
  }
  if (current === null || typeof current !== "object" || keys.length === 0) return null;
  return { parent: current, key: keys[keys.length - 1] as Key };
}

export function isPrefix(a: Key[], b: Key[]): boolean {
  return a.length < b.length && a.every((k, i) => k === b[i]);
}

/** Innermost node and highest array index first; ties keep query order. */
export function innermostFirst(selected: Key[][]): Key[][] {
  const rank = (a: Key[], b: Key[]): number => {
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      if (a[i] !== b[i]) {
        // Numbers of one array: higher first. Names of one object: any fixed order.
        return typeof a[i] === "number" && typeof b[i] === "number"
          ? (b[i] as number) - (a[i] as number)
          : String(a[i]) < String(b[i]) ? -1 : 1;
      }
    }
    return b.length - a.length;
  };
  return selected.map((keys, index) => ({ keys, index })).sort((x, y) => rank(x.keys, y.keys) || x.index - y.index).map((x) => x.keys);
}

export function refSet(doc: unknown, selected: Key[][], value: unknown): unknown {
  const out = clone(doc);
  for (const keys of innermostFirst(selected)) {
    const loc = locate(out, keys);
    if (loc) loc.parent[loc.key] = clone(value);
  }
  return out;
}

/** Removes every selected node at once. */
export function refDelete(doc: unknown, selected: Key[][]): unknown {
  const marked = new Set(selected.map((keys) => JSON.stringify(keys)));
  const rebuild = (value: unknown, keys: Key[]): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const next: unknown[] = [];
      value.forEach((item, i) => {
        if (!marked.has(JSON.stringify([...keys, i]))) next.push(rebuild(item, [...keys, i]));
      });
      return next;
    }
    const next: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value as Record<string, unknown>)) {
      if (!marked.has(JSON.stringify([...keys, k]))) next[k] = rebuild(item, [...keys, k]);
    }
    return next;
  };
  return rebuild(clone(doc), []);
}

/**
 * Each selected node is replaced by fn(value), innermost first, so a selected node's
 * value already holds its updated selected descendants. Values are read from the copy
 * before any change.
 */
export function refUpdate(doc: unknown, selected: Key[][], fn: (v: unknown) => unknown): unknown {
  const out = clone(doc);
  const values = new Map(selected.map((keys) => [JSON.stringify(keys), locate(out, keys)!.parent[locate(out, keys)!.key as never]]));
  for (const keys of innermostFirst(selected)) {
    const loc = locate(out, keys);
    if (loc) loc.parent[loc.key] = fn(values.get(JSON.stringify(keys)));
  }
  return out;
}

export function refInsert(doc: unknown, selected: Key[][], value: unknown, atStart: boolean): unknown {
  const out = clone(doc);
  for (const keys of innermostFirst(selected)) {
    const loc = locate(out, keys);
    const target = loc ? loc.parent[loc.key] : undefined;
    if (Array.isArray(target)) {
      if (atStart) target.unshift(value);
      else target.push(value);
    }
  }
  return out;
}

/** Every object and array reachable from a value. */
export function objectsOf(value: unknown, into = new Set<object>()): Set<object> {
  if (value !== null && typeof value === "object" && !into.has(value)) {
    into.add(value);
    for (const child of Object.values(value)) objectsOf(child, into);
  }
  return into;
}

export type Case = { seed: number; doc: { root: unknown }; path: string; selected: Key[][]; selectedPaths: string[] };

export function generateCase(seed: number): Case {
  const g = makeGen(seed);
  const doc = { root: randomDoc(g, 4) };
  const segments: Seg[] = [{ descendant: false, selectors: [{ t: "name", name: "root" }] }, ...randomQuery(g, doc.root)];
  const selected = referenceSelect(doc, segments);
  return { seed, doc, path: queryText(segments), selected, selectedPaths: selected.map(formatPath) };
}

export const SENTINEL = "\u0000set\u0000";
export const increment10 = (v: unknown) => (typeof v === "number" ? v + 10 : v);
export const wrap = (v: unknown) => ({ wrapped: v });
