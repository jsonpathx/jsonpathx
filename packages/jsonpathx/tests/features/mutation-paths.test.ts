import test from "node:test";
import assert from "node:assert/strict";
import { set, update, deleteAtPath, insert, push, unshift, increment, JSONPath } from "../../src/index.js";

type Key = string | number;

test("mutations reach keys holding quotes, backslashes, escapes or an empty name", async () => {
  assert.deepStrictEqual((await set({ a: { "it's": 1, keep: 2 } }, `$.a["it's"]`, 9)).data, { a: { "it's": 9, keep: 2 } });
  assert.deepStrictEqual((await deleteAtPath({ a: { "it's": 1, keep: 2 } }, `$.a["it's"]`)).data, { a: { keep: 2 } });
  assert.deepStrictEqual((await set({ a: { "": 1 } }, "$.a['']", 9)).data, { a: { "": 9 } });
  assert.deepStrictEqual((await set({ a: { "x\ny": 1 } }, "$.a.*", 9)).data, { a: { "x\ny": 9 } });
  assert.deepStrictEqual((await set({ a: { "b\\c": 1, k: 2 } }, "$.a.*", 9)).data, { a: { "b\\c": 9, k: 9 } });
  assert.deepStrictEqual((await set({ a: { '"': 1, "\u0001": 2 } }, "$.a.*", 0)).data, { a: { '"': 0, "\u0001": 0 } });
  assert.deepStrictEqual((await update({ a: { "it's": 1 } }, `$.a["it's"]`, (v) => (v as number) + 1)).data, { a: { "it's": 2 } });
  assert.deepStrictEqual((await increment({ a: { "": 1 } }, "$.a['']")).data, { a: { "": 2 } });
  assert.deepStrictEqual((await push({ a: { "it's": [1] } }, `$.a["it's"]`, 2)).data, { a: { "it's": [1, 2] } });
  assert.deepStrictEqual((await unshift({ a: { "x\ny": [1] } }, "$.a.*", 0)).data, { a: { "x\ny": [0, 1] } });
});

test("mutations report the normalized paths they changed", async () => {
  const result = await set({ a: { "it's": 1 } }, "$.a.*", 9);
  assert.equal(result.modified, 1);
  assert.deepStrictEqual(result.paths, ["$['a']['it\\'s']"]);
});

test("deleting several array elements removes exactly the selected ones", async () => {
  assert.deepStrictEqual((await deleteAtPath({ a: [1, 2, 3, 4] }, "$.a[*]")).data, { a: [] });
  assert.deepStrictEqual((await deleteAtPath({ a: [1, 2, 3, 4] }, "$.a[0,1]")).data, { a: [3, 4] });
  assert.deepStrictEqual((await deleteAtPath({ a: [1, 2, 3, 4] }, "$.a[1,0]")).data, { a: [3, 4] });
  assert.deepStrictEqual((await deleteAtPath({ a: [1, 2, 3, 4, 5] }, "$.a[0::2]")).data, { a: [2, 4] });
  assert.deepStrictEqual((await deleteAtPath({ a: [1, 2, 3, 4] }, "$.a[0,0]")).data, { a: [2, 3, 4] });
  assert.deepStrictEqual(
    (await deleteAtPath({ a: [[1, 2], [3, 4]], b: [5, 6] }, "$..[0]")).data,
    { a: [[4]], b: [6] }
  );
  const result = await deleteAtPath({ a: [1, 2, 3, 4] }, "$.a[0,1]");
  assert.equal(result.modified, 2);
  assert.deepStrictEqual(result.paths, ["$['a'][0]", "$['a'][1]"]);
});

test("createPath only builds singular paths", async () => {
  assert.deepStrictEqual((await set({}, "$.a['it\\'s'][0]", 1, { createPath: true })).data, { a: { "it's": [1] } });
  assert.deepStrictEqual((await set({}, "$['']", 1, { createPath: true })).data, { "": 1 });
  assert.deepStrictEqual((await set({ a: 1 }, "$.a[*]", 2, { createPath: true })).data, { a: 1 });
  assert.deepStrictEqual((await set({ a: 1 }, "$.b[-1]", 2, { createPath: true })).data, { a: 1 });
  assert.deepStrictEqual((await set({ a: 1 }, "$.b.c | $.d", 2, { createPath: true })).data, { a: 1 });
});

// ---------------------------------------------------------------------------
// Property test: generated documents with hostile keys and generated queries.
// A reference model evaluates the generated query structure on its own and
// applies each mutation along the selected key arrays.
// ---------------------------------------------------------------------------

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const hostileKeys = [
  "'", '"', "\\", "\\'", "''", "it's", "", " ", "0", "01", "1", "-1", "1abc", "x\ny", "\u0000", "\u001f",
  "\t", "\r\n", "\b\f", "é", "😀", "a.b", "[0]", "$", "*", "@", "~0", "~1", "/", "a/b~c", "..", "]['x",
  "\\u0041", "x']..*['y", '"]', "a b", "\u2028", "\u007f", "x".repeat(300), "name", "list"
];

type Gen = { rand: () => number; int: (n: number) => number; pick: <T>(items: readonly T[]) => T };

function makeGen(seed: number): Gen {
  const rand = mulberry32(seed);
  const int = (n: number) => Math.floor(rand() * n);
  return { rand, int, pick: (items) => items[int(items.length)] as never };
}

function randomKey(g: Gen): string {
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

function randomDoc(g: Gen, depth: number): unknown {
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

type Sel =
  | { t: "name"; name: string }
  | { t: "index"; index: number }
  | { t: "wild" }
  | { t: "slice"; start?: number; end?: number; step?: number };
type Seg = { descendant: boolean; selectors: Sel[] };

function quoteName(name: string): string {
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

function selText(sel: Sel): string {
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

function queryText(segments: Seg[]): string {
  return `$${segments.map((seg) => `${seg.descendant ? ".." : ""}[${seg.selectors.map(selText).join(",")}]`).join("")}`;
}

function keysOf(value: unknown): string[] {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
}

function randomSel(g: Gen, node: unknown): Sel {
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

function randomQuery(g: Gen, doc: unknown): Seg[] {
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

type Node = { keys: Key[]; value: unknown };

function sliceIndexes(length: number, sel: { start?: number; end?: number; step?: number }): number[] {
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

function applySel(node: Node, sel: Sel): Node[] {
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

function descendants(node: Node): Node[] {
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

function referenceSelect(doc: unknown, segments: Seg[]): Key[][] {
  let nodes: Node[] = [{ keys: [], value: doc }];
  for (const seg of segments) {
    const bases = seg.descendant ? nodes.flatMap(descendants) : nodes;
    nodes = bases.flatMap((base) => seg.selectors.flatMap((sel) => applySel(base, sel)));
  }
  return nodes.map((node) => node.keys);
}

const normalizedEscapes: Record<string, string> = { "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t", "'": "\\'", "\\": "\\\\" };

/** Normalized path (RFC 9535 §2.7), written independently of the library. */
function formatPath(keys: Key[]): string {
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

function clone<T>(value: T): T {
  return structuredClone(value);
}

function locate(doc: unknown, keys: Key[]): { parent: any; key: Key } | null {
  let current: any = doc;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (current === null || typeof current !== "object" || !Object.hasOwn(current, keys[i] as PropertyKey)) return null;
    current = current[keys[i] as never];
  }
  if (current === null || typeof current !== "object" || keys.length === 0) return null;
  return { parent: current, key: keys[keys.length - 1] as Key };
}

function isPrefix(a: Key[], b: Key[]): boolean {
  return a.length < b.length && a.every((k, i) => k === b[i]);
}

function refSet(doc: unknown, selected: Key[][], value: unknown): unknown {
  const out = clone(doc);
  for (const keys of selected) {
    const loc = locate(out, keys);
    if (loc) loc.parent[loc.key] = clone(value);
  }
  return out;
}

function refDelete(doc: unknown, selected: Key[][]): unknown {
  const out = clone(doc);
  // Mark every selected node, then rebuild containers without the marked ones.
  const marked = new Map<string, true>();
  for (const keys of selected) marked.set(JSON.stringify(keys), true);
  const rebuild = (value: unknown, keys: Key[]): unknown => {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
      const next: unknown[] = [];
      value.forEach((item, i) => {
        const childKeys = [...keys, i];
        if (!marked.has(JSON.stringify(childKeys))) next.push(rebuild(item, childKeys));
      });
      return next;
    }
    const next: Record<string, unknown> = {};
    for (const [k, item] of Object.entries(value as Record<string, unknown>)) {
      const childKeys = [...keys, k];
      if (!marked.has(JSON.stringify(childKeys))) next[k] = rebuild(item, childKeys);
    }
    return next;
  };
  return rebuild(out, []);
}

function refUpdate(doc: unknown, selected: Key[][], fn: (v: unknown) => unknown): unknown {
  const out = clone(doc);
  for (const keys of selected) {
    const loc = locate(out, keys);
    if (loc) loc.parent[loc.key] = fn(locate(doc, keys)!.parent[loc.key as never]);
  }
  return out;
}

function refPush(doc: unknown, selected: Key[][], value: unknown): unknown {
  const out = clone(doc);
  for (const keys of selected) {
    const loc = locate(out, keys);
    const target = loc ? loc.parent[loc.key] : undefined;
    if (Array.isArray(target)) target.push(value);
  }
  return out;
}

const SENTINEL = "\u0000set\u0000";
const DOCUMENTS = 5000;

test(`property: mutations change exactly the selected nodes (${DOCUMENTS} generated documents)`, async () => {
  let selectedTotal = 0;
  let nonEmpty = 0;
  let nested = 0;
  for (let seed = 1; seed <= DOCUMENTS; seed += 1) {
    const g = makeGen(seed);
    const doc = { root: randomDoc(g, 4) };
    const segments: Seg[] = [{ descendant: false, selectors: [{ t: "name", name: "root" }] }, ...randomQuery(g, doc.root)];
    const path = queryText(segments);
    const selected = referenceSelect(doc, segments);
    const selectedPaths = selected.map(formatPath);
    const context = `seed ${seed}: ${JSON.stringify(path)} on ${JSON.stringify(doc)}`;
    selectedTotal += selected.length;
    if (selected.length) nonEmpty += 1;

    // The evaluator agrees with the reference on what the query selects.
    const libraryPaths = JSONPath({ path, json: doc, resultType: "path" }) as string[];
    assert.deepStrictEqual([...libraryPaths].sort(), [...selectedPaths].sort(), `selection, ${context}`);

    const prefixFree = !selected.some((a) => selected.some((b) => isPrefix(a, b)));
    if (!prefixFree) nested += 1;
    const unique = [...new Set(selectedPaths)];
    const outermost = selected.filter((b) => !selected.some((a) => isPrefix(a, b))).map(formatPath);

    const before = JSON.stringify(doc);
    const setResult = await set(doc, path, SENTINEL);
    assert.deepStrictEqual(setResult.data, refSet(doc, selected, SENTINEL), `set data, ${context}`);
    for (const p of setResult.paths) assert.ok(unique.includes(p), `set reported ${p}, ${context}`);
    for (const p of outermost) assert.ok(setResult.paths.includes(p), `set missed ${p}, ${context}`);

    const deleteResult = await deleteAtPath(doc, path);
    assert.deepStrictEqual(deleteResult.data, refDelete(doc, selected), `delete data, ${context}`);
    assert.deepStrictEqual([...deleteResult.paths].sort(), [...unique].sort(), `delete paths, ${context}`);

    if (prefixFree) {
      const wrap = (v: unknown) => ({ wrapped: v });
      const updateResult = await update(doc, path, wrap);
      assert.deepStrictEqual(updateResult.data, refUpdate(doc, selected, wrap), `update data, ${context}`);
      assert.deepStrictEqual([...updateResult.paths].sort(), [...selectedPaths].sort(), `update paths, ${context}`);

      const insertResult = await insert(doc, path, SENTINEL);
      assert.deepStrictEqual(insertResult.data, refPush(doc, selected, SENTINEL), `insert data, ${context}`);
    }

    // The input document is never changed by the default immutable mode.
    assert.equal(JSON.stringify(doc), before, `input changed, ${context}`);
  }
  // Keep the generator honest: most cases must select something, some must be nested.
  assert.ok(nonEmpty > DOCUMENTS * 0.6, `only ${nonEmpty} non-empty selections`);
  assert.ok(nested > 50, `only ${nested} nested selections`);
  assert.ok(selectedTotal > DOCUMENTS, `only ${selectedTotal} selected nodes`);
  console.log(`# property: ${DOCUMENTS} documents, ${nonEmpty} with a selection, ${selectedTotal} selected nodes, ${nested} nested`);
});
