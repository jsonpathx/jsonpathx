import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JSONPath, JSONPathLimitError, query, querySync, set, streamArray } from "../../src/index.js";
import { DEFAULT_MAX_WORK } from "../../src/evaluator/limits.js";

// maxWork: nodes visited by queries inside filter expressions and function arguments are
// counted per query call; past the limit the query ends with a JSONPathLimitError.

/**
 * Upper bound for how long a refused reproducer may run in these tests. The goal is about
 * two seconds at the default on a developer machine; the bound leaves room for slow CI.
 */
const REFUSAL_TIME_BOUND_MS = 10_000;

function isWorkLimit(limit: number) {
  return (error: unknown) =>
    error instanceof JSONPathLimitError &&
    error.option === "maxWork" &&
    error.limit === limit &&
    /maxWork/.test(error.message);
}

/** `{ c: { c: ... {} } }` with `depth` nested objects below the root. */
function objectChain(depth: number): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let node = root;
  for (let i = 0; i < depth; i += 1) {
    const child: Record<string, unknown> = {};
    node.c = child;
    node = child;
  }
  return root;
}

/** `$[?$[?…$[?@]…]]` with `levels` filters, each one inside the one before. */
function nestedRootFilters(levels: number): string {
  let inner = "@";
  for (let i = 1; i < levels; i += 1) {
    inner = `$[?${inner}]`;
  }
  return `$[?${inner}]`;
}

/** `$[?@..[?@..[?…@.z…]]]` with `levels` `@..[?…]` steps; `z` never exists. */
function descendantFilterChain(levels: number): string {
  let inner = "@.z";
  for (let i = 0; i < levels; i += 1) {
    inner = `@..[?${inner}]`;
  }
  return `$[?${inner}]`;
}

/** `$[?count($[?count(…$[?@]…) > 0]) > 0]` with `levels` count() calls. */
function nestedCounts(levels: number): string {
  let inner = "$[?@]";
  for (let i = 0; i < levels; i += 1) {
    inner = `$[?count(${inner}) > 0]`;
  }
  return inner;
}

const sixKeys = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 };

const filterModes: { name: string; options: Record<string, unknown> }[] = [
  { name: "standard filters with eval off", options: {} },
  { name: "filterMode 'rfc'", options: { filterMode: "rfc" } }
];

function assertRefusedInTime(run: () => unknown, limit: number, label: string): void {
  const start = performance.now();
  assert.throws(run, isWorkLimit(limit), label);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < REFUSAL_TIME_BOUND_MS, `${label}: took ${Math.round(elapsed)} ms`);
}

// --- Reproducers ----------------------------------------------------------------------

test("maxWork: 28 nested $[?…] filters over a 6-key root end with a limit error at the default", () => {
  const path = nestedRootFilters(28);
  for (const mode of filterModes) {
    assertRefusedInTime(() => JSONPath({ ...mode.options, path, json: sixKeys }), DEFAULT_MAX_WORK, mode.name);
  }
});

test("maxWork: @..[?…] chains of 4, 5 and 6 levels over a 200-deep chain end with a limit error", () => {
  const doc = objectChain(200);
  for (const levels of [4, 5, 6]) {
    const path = descendantFilterChain(levels);
    for (const mode of filterModes) {
      assertRefusedInTime(
        () => JSONPath({ ...mode.options, path, json: doc }),
        DEFAULT_MAX_WORK,
        `${levels} levels, ${mode.name}`
      );
    }
  }
});

test("maxWork: nested count() arguments are charged", () => {
  for (const mode of filterModes) {
    assertRefusedInTime(
      () => JSONPath({ ...mode.options, path: nestedCounts(20), json: sixKeys }),
      DEFAULT_MAX_WORK,
      mode.name
    );
  }
});

test("maxWork: value() and match() arguments are charged", () => {
  const doc = { items: Array.from({ length: 300 }, (_, i) => ({ id: i, name: `n${i}` })) };
  // Each of the 300 items runs a 300-item filter: about 90,000 visits.
  const valuePath = "$.items[?@.id == value($.items[?@.id == 299].id)].name";
  const matchPath = "$.items[?match(value($.items[?@.id == 7].name), 'n7')].id";
  for (const mode of filterModes) {
    assert.throws(() => JSONPath({ ...mode.options, path: valuePath, json: doc, maxWork: 10_000 }), isWorkLimit(10_000));
    assert.deepStrictEqual(JSONPath({ ...mode.options, path: valuePath, json: doc, maxWork: 1_000_000 }), ["n299"]);
    assert.throws(() => JSONPath({ ...mode.options, path: matchPath, json: doc, maxWork: 10_000 }), isWorkLimit(10_000));
    const all = JSONPath({ ...mode.options, path: matchPath, json: doc, maxWork: 1_000_000 }) as unknown[];
    assert.equal(all.length, 300);
  }
});

test("maxWork: wildcards, slices and unions inside filters are charged", () => {
  const doc = { rows: Array.from({ length: 200 }, (_, i) => ({ v: Array.from({ length: 50 }, (_, j) => i + j) })) };
  for (const inner of ["@.v[*]", "@.v[0:50]", "@.v[0,1,2,3,4,5,6,7,8,9]", "$.rows[*].v[*]"]) {
    const path = `$.rows[?count(${inner}) == 9999]`;
    for (const mode of filterModes) {
      assert.throws(() => JSONPath({ ...mode.options, path, json: doc, maxWork: 1_000 }), isWorkLimit(1_000), inner);
      assert.deepStrictEqual(JSONPath({ ...mode.options, path, json: doc, maxWork: Infinity }), [], inner);
    }
  }
});

test("maxWork: the count is the nodes visited by queries inside filters", () => {
  // The top-level filter has one target ([1, 2, 3]); its query `@[*]` produces its start
  // node and three members: four nodes, at NODE_WORK (2) units each.
  const doc = { a: [1, 2, 3] };
  for (const mode of filterModes) {
    assert.deepStrictEqual(JSONPath({ ...mode.options, path: "$[?@[*]]", json: doc, maxWork: 8 }), [[1, 2, 3]]);
    assert.throws(() => JSONPath({ ...mode.options, path: "$[?@[*]]", json: doc, maxWork: 7 }), isWorkLimit(7));
  }
});

test("maxWork: one budget per query call, shared by all filters of the query", () => {
  const doc = { a: [1, 2, 3], b: [4, 5, 6] };
  // Two targets, each producing four nodes (eight units): sixteen in all.
  for (const mode of filterModes) {
    assert.equal((JSONPath({ ...mode.options, path: "$[?@[*]]", json: doc, maxWork: 16 }) as unknown[]).length, 2);
    assert.throws(() => JSONPath({ ...mode.options, path: "$[?@[*]]", json: doc, maxWork: 15 }), isWorkLimit(15));
    // Each call starts with a full budget.
    for (let i = 0; i < 3; i += 1) {
      assert.equal((JSONPath({ ...mode.options, path: "$[?@[*]]", json: doc, maxWork: 16 }) as unknown[]).length, 2);
    }
  }
});

// --- What is not charged -------------------------------------------------------------

test("maxWork: plain selectors of the query itself are never charged", () => {
  const doc = { items: Array.from({ length: 5_000 }, (_, i) => ({ id: i, tags: ["x", "y"], nested: { id: i } })) };
  assert.equal((JSONPath({ path: "$..*", json: doc, maxWork: 1 }) as unknown[]).length, 35_001);
  assert.equal((JSONPath({ path: "$.items[*].tags[*]", json: doc, maxWork: 1 }) as unknown[]).length, 10_000);
  assert.equal((JSONPath({ path: "$..id", json: doc, maxWork: 1, resultType: "path" }) as unknown[]).length, 10_000);
  // Filter targets of the query itself and simple member paths in a filter are not charged.
  for (const mode of filterModes) {
    assert.equal((JSONPath({ ...mode.options, path: "$.items[?@.id >= 0]", json: doc, maxWork: 1 }) as unknown[]).length, 5_000);
    assert.equal(
      (JSONPath({ ...mode.options, path: "$.items[?@.nested.id == $.items[0].id]", json: doc, maxWork: 1 }) as unknown[]).length,
      1
    );
  }
});

// --- Option handling -----------------------------------------------------------------

test("maxWork option: custom value, Infinity, and invalid values", async () => {
  for (const maxWork of [0, -1, 1.5, Number.NaN, "10", null, -Infinity]) {
    assert.throws(
      () => JSONPath({ path: "$.a", json: sixKeys, maxWork: maxWork as unknown as number }),
      (error: unknown) => error instanceof TypeError && /maxWork/.test((error as Error).message),
      String(maxWork)
    );
    await assert.rejects(
      set(structuredClone(sixKeys), "$.a", 1, { maxWork: maxWork as unknown as number }),
      TypeError,
      `set: ${String(maxWork)}`
    );
  }
  assert.deepStrictEqual(JSONPath({ path: "$.a", json: sixKeys, maxWork: 1 }), [1]);
  assert.deepStrictEqual(JSONPath({ path: "$.a", json: sixKeys, maxWork: Infinity }), [1]);
  assert.equal(DEFAULT_MAX_WORK, 8_000_000);
});

test("maxWork: ignoreEvalErrors does not hide the limit", () => {
  for (const mode of filterModes) {
    assert.throws(
      () => JSONPath({ ...mode.options, path: nestedRootFilters(28), json: sixKeys, ignoreEvalErrors: true }),
      isWorkLimit(DEFAULT_MAX_WORK),
      mode.name
    );
    assert.throws(
      () => JSONPath({ ...mode.options, path: "$[?@[*]]", json: { a: [1, 2, 3] }, maxWork: 7, ignoreEvalErrors: true }),
      isWorkLimit(7),
      mode.name
    );
  }
});

test("maxWork: every entry point applies it (querySync, cache, mutation)", async () => {
  const path = nestedRootFilters(28);
  assert.throws(() => querySync(path, sixKeys), isWorkLimit(DEFAULT_MAX_WORK));
  assert.throws(() => querySync(path, sixKeys, { enableCache: true }), isWorkLimit(DEFAULT_MAX_WORK));
  assert.throws(() => querySync("$[?@[*]]", { a: [1, 2, 3] }, { maxWork: 7, filterMode: "rfc" }), isWorkLimit(7));
  await assert.rejects(set(structuredClone(sixKeys), path, 0), isWorkLimit(DEFAULT_MAX_WORK));
  await assert.rejects(set({ a: [1, 2, 3] }, "$[?@[*]]", 0, { maxWork: 7 }), isWorkLimit(7));
  const changed = await set({ a: [1, 2, 3] }, "$[?@[*]]", 0, { maxWork: 8 });
  assert.deepStrictEqual(changed.data, { a: 0 });
});

test("maxWork: async and streaming calls each get their own budget, also when interleaved", async () => {
  const doc = { a: [1, 2, 3] };
  // Two streams over the same items run interleaved on the event loop; each item is one
  // query call with its own budget of 8.
  const items = Array.from({ length: 20 }, () => doc);
  const collect = async (maxWork: number) => {
    const out: unknown[] = [];
    for await (const entry of streamArray(items, "$[?@[*]]", { maxWork })) {
      out.push(entry.value);
    }
    return out;
  };
  const [first, second] = await Promise.all([collect(8), collect(8)]);
  assert.equal(first.length, 20);
  assert.equal(second.length, 20);
  await assert.rejects(Promise.all([collect(8), collect(7)]), isWorkLimit(7));
  const results = await Promise.all([
    query("$[?@[*]]", doc, { maxWork: 8 }),
    query("$[?@[*]]", doc, { maxWork: 8 }),
    query("$[?@[*]]", doc, { maxWork: 8 })
  ]);
  assert.deepStrictEqual(results, [[[1, 2, 3]], [[1, 2, 3]], [[1, 2, 3]]]);
});

test("maxWork: a query started from a callback has its own budget and leaves the outer one", () => {
  const doc = { a: [1, 2, 3], b: [4, 5, 6] };
  let inner: unknown;
  const outer = JSONPath({
    path: "$[?@[*]]",
    json: doc,
    maxWork: 16,
    callback: () => {
      inner = JSONPath({ path: "$[?@[*]]", json: doc, maxWork: 16 });
    }
  }) as unknown[];
  assert.equal(outer.length, 2);
  assert.equal((inner as unknown[]).length, 2);
});

test("maxWork: result types and paths do not change what is charged", () => {
  for (const resultType of ["value", "path", "pointer", "parent", "parentProperty", "all"] as const) {
    assert.throws(
      () => JSONPath({ path: "$[?@[*]]", json: { a: [1, 2, 3] }, maxWork: 7, resultType }),
      isWorkLimit(7),
      resultType
    );
    assert.doesNotThrow(() => JSONPath({ path: "$[?@[*]]", json: { a: [1, 2, 3] }, maxWork: 8, resultType }), resultType);
  }
});

test("maxWork: eval 'safe' cannot run queries inside filters, so the reproducers end at once", () => {
  for (const path of [nestedRootFilters(28), descendantFilterChain(6), nestedCounts(20)]) {
    const start = performance.now();
    try {
      JSONPath({ path, json: path.includes("..") ? objectChain(200) : sixKeys, eval: "safe" });
    } catch (error) {
      assert.ok(!(error instanceof JSONPathLimitError), path);
    }
    assert.ok(performance.now() - start < 1_000, path);
  }
});

// --- Unchanged results ----------------------------------------------------------------

test("maxWork: Infinity and the default give the same results where the cap is not reached", () => {
  const doc = objectChain(12);
  const small = { a: { x: 1 }, b: { x: 2, c: { x: 3 } }, list: [1, 2, 3] };
  const cases: [string, unknown][] = [
    [nestedRootFilters(4), sixKeys],
    [descendantFilterChain(2), doc],
    [descendantFilterChain(3), doc],
    [nestedCounts(3), sixKeys],
    ["$..[?@..[?@ == 3]]", small],
    ["$[?count(@..*) > 1]", small],
    ["$.list[?@ > $.list[0]]", small],
    ["$[?@.x == value($..x[-1:])]", small]
  ];
  for (const [path, json] of cases) {
    for (const mode of filterModes) {
      for (const resultType of ["value", "path"] as const) {
        const unlimited = JSONPath({ ...mode.options, path, json, resultType, maxWork: Infinity });
        const limited = JSONPath({ ...mode.options, path, json, resultType });
        assert.deepStrictEqual(limited, unlimited, `${path} ${mode.name} ${resultType}`);
      }
    }
  }
  // Exact results for a few of them.
  assert.deepStrictEqual(JSONPath({ path: nestedRootFilters(4), json: sixKeys, maxWork: Infinity }), [1, 2, 3, 4, 5, 6]);
  assert.deepStrictEqual(JSONPath({ path: "$..[?@..[?@ == 3]]", json: small, maxWork: Infinity }), [
    small.b,
    small.list,
    small.b.c
  ]);
});

// --- A realistic heavy query ----------------------------------------------------------

/** 28,488 car records with a few lookup tables, generated without randomness. */
function carDataset() {
  const makes = ["Toyota", "Ford", "BMW", "Honda", "Audi", "Kia", "Tesla", "Fiat", "Volvo", "Mazda"];
  const features = ["sunroof", "navigation", "heated seats", "towbar", "camera", "awd", "leather"];
  const cars = [];
  for (let i = 0; i < 28_488; i += 1) {
    const make = makes[i % makes.length] as string;
    cars.push({
      id: i,
      make,
      model: `${make.slice(0, 3).toUpperCase()}-${(i * 7) % 97}`,
      year: 2000 + (i % 25),
      price: 5_000 + ((i * 7919) % 60_000),
      mileage: (i * 104_729) % 300_000,
      features: features.filter((_, j) => (i + j) % 3 === 0),
      dealer: { city: `City ${i % 40}`, rating: (i % 5) + 1 }
    });
  }
  const limits = makes.map((make, i) => ({ make, maxPrice: 20_000 + i * 4_000 }));
  return { stats: { minYear: 2015, maxMileage: 120_000 }, limits, cars };
}

test("maxWork: a realistic heavy query over 28,488 cars stays under the default", () => {
  const data = carDataset();
  const queries = [
    // Each car compared with $-rooted values and with a lookup table filtered per car.
    "$.cars[?@.year >= $.stats.minYear && @.mileage <= $.stats.maxMileage && @.price <= value($.limits[?@.make == 'Toyota'].maxPrice)].id",
    "$.cars[?@.features[?@ == 'sunroof'] && @.features[?@ == 'towbar']].model",
    "$.cars[?count(@.features[*]) >= 3 && @.dealer.rating > 3].id",
    "$.cars[?@.make == value($.limits[?@.maxPrice > 55000].make)].price"
  ];
  for (const path of queries) {
    for (const mode of filterModes) {
      const limited = JSONPath({ ...mode.options, path, json: data }) as unknown[];
      const unlimited = JSONPath({ ...mode.options, path, json: data, maxWork: Infinity }) as unknown[];
      assert.ok(limited.length > 0, `${path}: no results`);
      assert.deepStrictEqual(limited, unlimited, path);
    }
  }
});

// --- Steps whose cost grows with a value's size ------------------------------------------

/** `$[?$[?…$[?leaf]…]]` with `levels` filters around `leaf`. */
function nestedAround(levels: number, leaf: string): string {
  let inner = leaf;
  for (let i = 1; i < levels; i += 1) {
    inner = `$[?${inner}]`;
  }
  return `$[?${inner}]`;
}

const filler = { c: 1, d: 2, e: 3, f: 4 };
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const keyed = (n: number) => Object.fromEntries(range(n).map((i) => [`k${i}`, i]));
const longString = (n: number, last = "x") => "x".repeat(n - 1) + last;

const sizeReproducers: { name: string; leaf: string; json: unknown; levels: number; options?: Record<string, unknown> }[] = [
  { name: "== on equal 20,000-element arrays", leaf: "@ == $.b", json: { a: range(20_000), b: range(20_000), ...filler }, levels: 8 },
  { name: "== on equal 20,000-member objects", leaf: "@ == $.b", json: { a: keyed(20_000), b: keyed(20_000), ...filler }, levels: 8 },
  { name: "== on equal 1 MB strings", leaf: "@ == $.b", json: { a: longString(1 << 20), b: longString(1 << 20), ...filler }, levels: 8 },
  { name: "< on 1 MB strings", leaf: "@ < $.b", json: { a: longString(1 << 20), b: longString(1 << 20), ...filler }, levels: 8 },
  { name: "length() of a 50,000-member object", leaf: "length($.a) > 1", json: { a: keyed(50_000), ...filler, g: 5 }, levels: 7 },
  {
    name: "search() on 65,536-character strings",
    leaf: "search(@, 'zz')",
    json: { a: longString(65_536, "a"), b: longString(65_536, "b"), ...filler },
    levels: 8
  },
  {
    name: "match() on memoised 16,000-character strings",
    leaf: "match(@, 'x*')",
    json: { a: longString(16_000, "a"), b: longString(16_000, "b"), ...filler },
    levels: 10
  }
];

for (const reproducer of sizeReproducers) {
  test(`maxWork: ${reproducer.name} inside nested filters is charged`, () => {
    const path = nestedAround(reproducer.levels, reproducer.leaf);
    for (const mode of filterModes) {
      assertRefusedInTime(
        () => JSONPath({ ...mode.options, ...reproducer.options, path, json: reproducer.json }),
        DEFAULT_MAX_WORK,
        mode.name
      );
    }
    // One level runs and gives the same result with and without a budget.
    const single = nestedAround(1, reproducer.leaf);
    for (const mode of filterModes) {
      assert.deepStrictEqual(
        JSONPath({ ...mode.options, path: single, json: reproducer.json }),
        JSONPath({ ...mode.options, path: single, json: reproducer.json, maxWork: Infinity }),
        mode.name
      );
    }
  });
}

test("maxWork: comparisons and functions charge by size at the top level too", () => {
  const items = range(50).map(() => ({ list: range(1_000), map: keyed(1_000), s: longString(64_000) }));
  const doc = { items, list: range(1_000), map: keyed(1_000), s: longString(64_000) };
  const cases = [
    "$.items[?@.list == $.list]",
    "$.items[?@.map == $.map]",
    "$.items[?@.s == $.s]",
    "$.items[?@.s >= $.s]",
    "$.items[?length(@.map) > 0]",
    "$.items[?search(@.s, 'q')]"
  ];
  for (const path of cases) {
    for (const mode of filterModes) {
      assert.throws(() => JSONPath({ ...mode.options, path, json: doc, maxWork: 1_000 }), isWorkLimit(1_000), path);
      assert.equal((JSONPath({ ...mode.options, path, json: doc, maxWork: Infinity }) as unknown[]).length, path.includes("search") ? 0 : 50, path);
    }
  }
  // Short strings and scalars cost nothing extra (compiling a pattern once costs its states).
  const small = { items: range(5_000).map((i) => ({ name: `n${i}`, n: i })) };
  for (const mode of filterModes) {
    assert.equal(
      (JSONPath({ ...mode.options, path: "$.items[?@.name == 'n7' || @.n < 10 || match(@.name, 'n1.*')]", json: small, maxWork: 1_000 }) as unknown[]).length,
      1_120
    );
  }
});

test("maxWork: patterns taken from the document are charged when compiled", () => {
  const path = "$.items[?match(@.s, @.p)]";
  // Compiled patterns are cached, so each mode gets patterns of its own.
  for (const [m, mode] of filterModes.entries()) {
    const doc = { items: range(300).map((i) => ({ s: "abc", p: `(a|b){0,10}${"x".repeat(100)}${m}-${i}` })) };
    const options = { ...mode.options, allowDynamicRegex: true };
    assert.throws(() => JSONPath({ ...options, path, json: doc, maxWork: 1_000 }), isWorkLimit(1_000));
    assert.deepStrictEqual(JSONPath({ ...options, path, json: doc, maxWork: Infinity }), []);
  }
});

test("maxWork: eval 'safe' expressions charge string, length and array work", () => {
  const items = range(50).map(() => ({ s: longString(64_000), map: keyed(1_000), list: range(2_000) }));
  const doc = { items, t: longString(64_000) };
  const cases = [
    "$.items[?(@.s === @root.t)]",
    "$.items[?(@.s == @root.t)]",
    "$.items[?(@.s < @root.t)]",
    "$.items[?(@.s + 'y' === 'z')]",
    "$.items[?(@.s.toLowerCase() === 'z')]",
    "$.items[?(@.s.includes('q'))]",
    "$.items[?(length(@.s) === 1)]",
    "$.items[?(length(@.map) === 1)]",
    "$.items[?(@.list.includes(-1))]"
  ];
  for (const path of cases) {
    const json = path.includes("@root.t") ? doc : { items };
    const options = { eval: "safe" as const, sandbox: {} };
    assert.throws(() => JSONPath({ ...options, path, json, maxWork: 1_000 }), isWorkLimit(1_000), path);
    assert.doesNotThrow(() => JSONPath({ ...options, path, json, maxWork: Infinity }), path);
  }
});

// --- Fan-out is charged before it is built ------------------------------------------------

const fanOutFixture = fileURLToPath(new URL("./max-work-fan-out.fixture.ts", import.meta.url));

for (const name of ["index-unions", "wildcard-unions", "descendant-union"]) {
  test(`maxWork: ${name} inside a filter ends with a limit error within a 512 MB heap`, () => {
    for (const mode of ["default", "rfc"]) {
      const child = spawnSync(
        process.execPath,
        ["--max-old-space-size=512", "--import", "tsx", fanOutFixture, name, mode],
        { encoding: "utf8", timeout: 60_000, cwd: fileURLToPath(new URL("../..", import.meta.url)) }
      );
      assert.equal(child.status, 0, `${name} ${mode}: exit ${child.status} ${child.signal ?? ""} ${child.stderr.slice(-500)}`);
      const outcome = JSON.parse(child.stdout.trim().split("\n").pop() as string);
      assert.equal(outcome.option, "maxWork", `${name} ${mode}: ${child.stdout}`);
      assert.equal(outcome.limit, DEFAULT_MAX_WORK);
      assert.ok(outcome.ms < REFUSAL_TIME_BOUND_MS, `${name} ${mode}: took ${outcome.ms} ms`);
    }
  });
}
