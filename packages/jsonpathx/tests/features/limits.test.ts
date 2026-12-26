import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath, JSONPathLimitError } from "../../src/index.js";
import { ParseError } from "../../src/parser/errors.js";
import { filterParseWork } from "../../src/filter/rfc.js";
import { pathWork } from "../../src/evaluator/context.js";
import { BoundedCache, moduleCaches } from "../../src/core/bounded-cache.js";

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

/** `[[[...[]]]]` with `depth` nested arrays below the root. */
function arrayChain(depth: number): unknown[] {
  const root: unknown[] = [];
  let node = root;
  for (let i = 0; i < depth; i += 1) {
    const child: unknown[] = [];
    node.push(child);
    node = child;
  }
  return root;
}

function isDepthLimit(limit: number) {
  return (error: unknown) =>
    error instanceof JSONPathLimitError &&
    error.limit === limit &&
    /maxDepth/.test(error.message) &&
    !(error instanceof RangeError);
}

// --- Recursive descent: depth limit -------------------------------------------------

test("maxDepth: `..` on a 100,000-deep document ends with a limit error at the default 1,000", () => {
  const doc = objectChain(100_000);
  for (const resultType of ["value", "path", "pointer", "all"] as const) {
    assert.throws(() => JSONPath({ path: "$..*", json: doc, resultType }), isDepthLimit(1000), resultType);
  }
  assert.throws(() => JSONPath({ path: "$..c", json: doc }), isDepthLimit(1000));
  assert.throws(() => JSONPath({ path: "$..[?@.c]", json: doc, filterMode: "rfc" }), isDepthLimit(1000));
  assert.throws(() => JSONPath({ path: "$[?@..x]", json: [doc], filterMode: "rfc" }), isDepthLimit(1000));
  assert.throws(() => JSONPath({ path: "$..*", json: arrayChain(100_000) }), isDepthLimit(1000));
});

test("maxDepth: nodes down to the limit are listed, one level more is refused", () => {
  const atLimit = JSONPath({ path: "$..*", json: objectChain(1000) }) as unknown[];
  assert.equal(atLimit.length, 1000);
  assert.throws(() => JSONPath({ path: "$..*", json: objectChain(1001) }), isDepthLimit(1000));
  // The limit counts levels below the node where `..` starts.
  const nested = { a: { b: objectChain(1000) } };
  assert.equal((JSONPath({ path: "$.a.b..*", json: nested }) as unknown[]).length, 1000);
});

test("maxDepth option: custom value, Infinity, and invalid values", () => {
  const doc = objectChain(10);
  assert.throws(() => JSONPath({ path: "$..*", json: doc, maxDepth: 9 }), isDepthLimit(9));
  assert.equal((JSONPath({ path: "$..*", json: doc, maxDepth: 10 }) as unknown[]).length, 10);
  assert.equal((JSONPath({ path: "$..*", json: objectChain(5000), maxDepth: Infinity }) as unknown[]).length, 5000);
  for (const maxDepth of [0, -1, 1.5, Number.NaN, "10", null]) {
    assert.throws(
      () => JSONPath({ path: "$.c", json: doc, maxDepth: maxDepth as unknown as number }),
      TypeError,
      String(maxDepth)
    );
  }
});

test("maxDepth: ignoreEvalErrors does not hide the limit", () => {
  const doc = [objectChain(2000)];
  assert.throws(
    () => JSONPath({ path: "$[?@..x]", json: doc, filterMode: "rfc", ignoreEvalErrors: true }),
    isDepthLimit(1000)
  );
});

// --- Recursive descent: cycles --------------------------------------------------------

test("cycles: a value that is its own ancestor is listed once and not walked again", () => {
  const cyclic: Record<string, unknown> = { a: { b: 1 } };
  (cyclic.a as Record<string, unknown>).self = cyclic;
  assert.deepEqual(JSONPath({ path: "$..*", json: cyclic, resultType: "path" }), [
    "$['a']",
    "$['a']['b']",
    "$['a']['self']"
  ]);
  const values = JSONPath({ path: "$..*", json: cyclic }) as unknown[];
  assert.equal(values.length, 3);
  assert.equal(values[2], cyclic);
  assert.deepEqual(JSONPath({ path: "$..b", json: cyclic }), [1]);

  const list: unknown[] = [1];
  list.push(list);
  assert.deepEqual(JSONPath({ path: "$..*", json: list, resultType: "path" }), ["$[0]", "$[1]"]);

  // A cycle further down, reached from a node that is not the root.
  const inner: Record<string, unknown> = { v: 2 };
  inner.loop = { back: inner };
  assert.deepEqual(JSONPath({ path: "$.x..*", json: { x: inner }, resultType: "path" }), [
    "$['x']['v']",
    "$['x']['loop']",
    "$['x']['loop']['back']"
  ]);
  assert.deepEqual(JSONPath({ path: "$[?@..v]", json: [inner], filterMode: "rfc" }), [inner]);
});

test("cycles: long ancestor chains, with and without a depth limit", () => {
  for (const length of [5, 40, 300]) {
    // A chain of `length` objects whose last member points back to the first.
    const doc = objectChain(length);
    let last = doc;
    for (let i = 0; i < length; i += 1) {
      last = last.c as Record<string, unknown>;
    }
    last.back = doc;
    last.list = [doc, [last]];
    for (const maxDepth of [undefined, Infinity]) {
      const paths = JSONPath({ path: "$..*", json: doc, resultType: "path", maxDepth }) as string[];
      // c at each level, then back, list, list[0], list[1] and list[1][0].
      assert.equal(paths.length, length + 5, `length ${length}`);
      assert.equal(paths[paths.length - 1], `$${"['c']".repeat(length)}['list'][1][0]`);
    }
  }
});

test("cycles: shared values that are not cycles are walked at every position", () => {
  const shared = { x: 1, y: [2, 3] };
  const doc = { a: shared, b: [shared, shared] };
  const copy = structuredClone(doc);
  for (const path of ["$..*", "$..x", "$..y[*]"]) {
    assert.deepEqual(
      JSONPath({ path, json: doc, resultType: "path" }),
      JSONPath({ path, json: copy, resultType: "path" }),
      path
    );
    assert.deepEqual(JSONPath({ path, json: doc }), JSONPath({ path, json: copy }), path);
  }
  assert.equal((JSONPath({ path: "$..x", json: doc }) as unknown[]).length, 3);
});

// --- Path tracking ----------------------------------------------------------------------

test("path tracking: `$..*` with paths does work linear in depth", () => {
  for (const depth of [5000, 10_000, 20_000]) {
    const doc = arrayChain(depth);
    pathWork.steps = 0;
    const paths = JSONPath({ path: "$..*", json: doc, resultType: "path", maxDepth: Infinity }) as string[];
    assert.equal(paths.length, depth);
    assert.ok(pathWork.steps <= 4 * depth, `depth ${depth}: ${pathWork.steps} steps`);
    assert.equal(paths[2], "$[0][0][0]");
    assert.equal(paths[depth - 1]?.length, 1 + 3 * depth);

    pathWork.steps = 0;
    const all = JSONPath({ path: "$..*", json: doc, resultType: "all", maxDepth: Infinity }) as Array<{ pointer: string }>;
    assert.equal(all.length, depth);
    assert.ok(pathWork.steps <= 4 * depth, `depth ${depth} (all): ${pathWork.steps} steps`);
    assert.equal(all[1]?.pointer, "/0/0");
  }
});

test("path tracking: paths, pointers, parents and key arrays are unchanged", () => {
  const doc = { "a'b": [{ "x/y": 1, "~": [true] }], n: null };
  // Same output as 0.3.1.
  assert.deepEqual(JSONPath({ path: "$..*", json: doc, resultType: "path" }), [
    "$['a\\'b']",
    "$['n']",
    "$['a\\'b'][0]",
    "$['a\\'b'][0]['x/y']",
    "$['a\\'b'][0]['~']",
    "$['a\\'b'][0]['~'][0]"
  ]);
  assert.deepEqual(JSONPath({ path: "$..*", json: doc, resultType: "pointer" }), [
    "/a'b",
    "/n",
    "/a'b/0",
    "/a'b/0/x~1y",
    "/a'b/0/~0",
    "/a'b/0/~0/0"
  ]);
  assert.deepEqual(JSONPath({ path: "$..['x/y']^", json: doc, resultType: "path" }), ["$['a\\'b'][0]"]);
  assert.deepEqual(JSONPath({ path: "$['a\\'b'][0].*~", json: doc }), ["x/y", "~"]);
  const chain = JSONPath({ path: "$..['~'][0]", json: doc, resultType: "parentChain" }) as Array<
    Array<{ property: string | number }>
  >;
  assert.deepEqual(
    chain[0]?.map((entry) => entry.property),
    ["a'b", 0, "~", 0]
  );
  const seen: string[][] = [];
  JSONPath({
    path: "$..[?(@path && @path.length >= 2)]",
    json: doc,
    eval: "native",
    callback: () => undefined
  });
  JSONPath({
    path: "$['a\\'b'][0][?(seen(@path))]",
    json: doc,
    eval: "native",
    sandbox: { seen: (p: string[]) => (seen.push([...p]), false) }
  });
  assert.deepEqual(seen, [
    ["a'b", 0, "x/y"],
    ["a'b", 0, "~"]
  ]);
});

// --- Module caches ----------------------------------------------------------------------

test("module caches stay within their entry and key-size bounds", () => {
  const doc = { a: [{ b: 1, s: "x" }, { b: 2, s: "y" }] };
  for (let i = 0; i < 3000; i += 1) {
    JSONPath({ path: `$.a[?@.b == ${i}]`, json: doc, filterMode: "rfc" });
    JSONPath({ path: `$.a[?match(@.s, 'x${i}')]`, json: doc, filterMode: "rfc" });
    JSONPath({ path: `$.a[?(@.b === ${i})]`, json: doc, eval: "safe" });
    JSONPath({ path: `$.a[?(@.b === ${i})]`, json: doc, eval: "native" });
    JSONPath({ path: `$..k${i}`, json: doc });
  }
  // One very long path is evaluated but not kept.
  JSONPath({ path: `$.a[?@.s == '${"z".repeat(600_000)}']`, json: doc, filterMode: "rfc" });
  const caches = moduleCaches();
  const names = caches.map((cache) => cache.name).sort();
  for (const name of ["compiled path", "native expression", "normalized expression", "safe program", "regex policy", "I-Regexp"]) {
    assert.ok(names.includes(name), `${name} is registered (have ${names.join(", ")})`);
  }
  for (const cache of caches) {
    assert.ok(cache.size <= cache.maxEntries, `${cache.name}: ${cache.size} entries`);
    assert.ok(cache.keyUnits <= cache.maxKeyUnits, `${cache.name}: ${cache.keyUnits} key units`);
  }
  assert.ok(caches.some((cache) => cache.name === "compiled path" && cache.size === cache.maxEntries));
});

test("BoundedCache: evicts by count and by key size, giving used entries a second chance", () => {
  const cache = new BoundedCache<number>("test", 3, 10);
  cache.set("a", 1);
  cache.set("b", 2);
  cache.set("c", 3);
  assert.equal(cache.get("a"), 1); // a is marked as used
  cache.set("d", 4); // a moves to the newest position; b, the oldest unused entry, goes
  assert.equal(cache.get("b"), undefined);
  assert.deepEqual([cache.size, cache.keyUnits], [3, 3]);
  cache.set("eeeeeeee", 5); // 8 units: c goes (count), then 1 + 1 + 8 <= 10
  assert.deepEqual([cache.size, cache.keyUnits], [3, 10]);
  cache.set("ff", 6); // 2 units: a and d go (key size)
  assert.deepEqual([cache.size, cache.keyUnits], [2, 10]);
  assert.deepEqual(
    ["a", "c", "d", "eeeeeeee", "ff"].map((key) => cache.get(key)),
    [undefined, undefined, undefined, 5, 6]
  );
  cache.set("k".repeat(11), 7); // larger than the whole budget: not kept
  assert.equal(cache.get("k".repeat(11)), undefined);
  assert.deepEqual([cache.size, cache.keyUnits], [2, 10]);
  cache.set("ff", 8); // replacing a key keeps the counts right
  assert.deepEqual([cache.size, cache.keyUnits], [2, 10]);
  assert.equal(cache.get("ff"), 8);
});

// --- Filter nesting ---------------------------------------------------------------------

function isNestingError(error: unknown) {
  return error instanceof ParseError && /nesting/.test(error.message);
}

test("filter nesting: 64 levels parse, 65 levels give a parse error", () => {
  const doc = [{ a: 1 }];
  const rfc = (path: string) => JSONPath({ path, json: doc, filterMode: "rfc" });
  // (`[?( ... )]` is the filter's own delimiter, so the groups follow another operand.)
  assert.deepEqual(rfc(`$[?@.a && ${"(".repeat(64)}@.a${")".repeat(64)}]`), [{ a: 1 }]);
  assert.throws(() => rfc(`$[?@.a && ${"(".repeat(65)}@.a${")".repeat(65)}]`), isNestingError);
  assert.deepEqual(rfc(`$[?${"!".repeat(64)}@.a]`), [{ a: 1 }]);
  assert.throws(() => rfc(`$[?${"!".repeat(65)}@.a]`), isNestingError);
  // A filter inside a query is one level deeper: the outermost filter and 64 nested ones.
  assert.doesNotThrow(() => rfc(`$${"[?@".repeat(65)}${"]".repeat(65)}`));
  assert.throws(() => rfc(`$${"[?@".repeat(66)}${"]".repeat(66)}`), isNestingError);
  assert.doesNotThrow(() => rfc(`$[?@[?@.a && ${"(".repeat(63)}@.a${")".repeat(63)}]]`));
  assert.throws(() => rfc(`$[?@[?@.a && ${"(".repeat(64)}@.a${")".repeat(64)}]]`), isNestingError);
  // A function call is a level.
  assert.deepEqual(rfc(`$[?${"(".repeat(63)}length(@.a) == 1${")".repeat(63)} || @.a]`), [{ a: 1 }]);
  assert.throws(() => rfc(`$[?${"(".repeat(64)}length(@.a) == 1${")".repeat(64)} || @.a]`), isNestingError);
});

test("filter nesting: 5,000 levels give a parse error, not a RangeError", () => {
  const doc = [{ a: 1 }];
  const n = 5000;
  for (const path of [
    `$[?${"(".repeat(n)}@.a${")".repeat(n)}]`,
    `$[?${"!(".repeat(n)}@.a${")".repeat(n)}]`,
    `$[?${"!".repeat(n)}@.a]`,
    `$${"[?@".repeat(n)}${"]".repeat(n)}`
  ]) {
    assert.throws(() => JSONPath({ path, json: doc, filterMode: "rfc" }), isNestingError, path.slice(0, 12));
  }
});

test("filter nesting: long && and || chains are not nesting and evaluate", () => {
  const doc = [{ a: 1, b: 2 }, { a: 1, b: 3 }];
  const n = 5000;
  const all = `$[?@.a == 1${" && @.a == 1".repeat(n)} && @.b == 2]`;
  assert.deepEqual(JSONPath({ path: all, json: doc, filterMode: "rfc" }), [{ a: 1, b: 2 }]);
  const any = `$[?@.a == 9${" || @.a == 9".repeat(n)} || @.b == 3]`;
  assert.deepEqual(JSONPath({ path: any, json: doc, filterMode: "rfc" }), [{ a: 1, b: 3 }]);
  const mixed = `$[?@.b == 9 || @.a == 1 && @.b == 2${" || @.b == 9".repeat(n)}]`;
  assert.deepEqual(JSONPath({ path: mixed, json: doc, filterMode: "rfc" }), [{ a: 1, b: 2 }]);
});

test("filter nesting: parse work is linear in the query length at any depth", () => {
  const body = Array(25_000).fill("@.a").join(" && "); // about 175,000 characters
  for (const depth of [1, 30, 62]) {
    const path = `$[?@${"[?@".repeat(depth)}[?${body}]${"]".repeat(depth)}]`;
    filterParseWork.units = 0;
    // Every filter inside a query is parsed with the filter around it, so each of the at
    // most 65 levels reads the text below it twice (parser, its query).
    assert.deepEqual(JSONPath({ path, json: [1, 2], filterMode: "rfc" }), []);
    assert.ok(filterParseWork.units <= 130 * path.length + 1000, `depth ${depth}: ${filterParseWork.units} for ${path.length}`);
  }
  const deepest = `$[?@${"[?@".repeat(62)}[?${"(".repeat(1)}@.a${")".repeat(1)}]${"]".repeat(62)}]`;
  assert.doesNotThrow(() => JSONPath({ path: deepest, json: [{ a: 1 }], filterMode: "rfc" }));
});

test("filter nesting: the error gives the position where the cap is passed", () => {
  const path = `$[?@.a && ${"(".repeat(70)}@.a${")".repeat(70)}]`;
  assert.throws(
    () => JSONPath({ path, json: [{ a: 1 }], filterMode: "rfc" }),
    (error: unknown) => error instanceof ParseError && error.index === "@.a && ".length + 64
  );
});

// --- Filter nesting hidden from a lexical check (JPX-22) --------------------------------

/** `[[...[1]]]` with `depth` arrays around 1. */
function wrapped(depth: number): unknown {
  let doc: unknown = [1];
  for (let i = 0; i < depth; i += 1) {
    doc = [doc];
  }
  return doc;
}

function assertNestingRefused(path: string, json: unknown, label: string) {
  assert.throws(
    () => JSONPath({ path, json, filterMode: "rfc" }),
    (error: unknown) =>
      !(error instanceof RangeError) &&
      error instanceof ParseError &&
      /nesting is deeper than 64 levels/.test(error.message),
    label
  );
}

test("filter nesting: quotes, backticks and backslashes do not hide deep nesting", () => {
  for (const n of [70, 5000]) {
    const atInner = `${"@[?".repeat(n)}@${"]".repeat(n)}`;
    const rootInner = `${"$[?".repeat(n)}@${"]".repeat(n)}`;
    const fill = ["@.a", "@.a"].join("&&");
    assertNestingRefused(`$[?@${"[?@".repeat(n)}[?${fill}]${"]".repeat(n)}]`, [{ a: 1 }], `plain ${n}`);
    assertNestingRefused(`$[?${atInner}]`, wrapped(n + 5), `@-nested ${n}`);
    // A backtick name ending in a backslash and a quote: a lexical scan sees a string.
    assertNestingRefused(`$[?@.\`\\' == 1 || ${atInner} || 'x' == 'x']`, wrapped(n + 5), `backtick ' ${n}`);
    assertNestingRefused(`$[?@.\`\\' == 1 || ${rootInner} || 'x' == 'x']`, [1], `backtick $ ${n}`);
    assertNestingRefused(`$[?@.\`\\" == 1 || ${rootInner} || "x" == "x"]`, [1], `backtick " ${n}`);
    // Over a shallow document the deep filters are never evaluated, but still refused.
    assertNestingRefused(`$[?@.\`\\' == 1 || ${atInner} || 'x' == 'x']`, [[1]], `shallow ${n}`);
    // An unterminated string is a syntax error, whatever follows it.
    assert.throws(
      () => JSONPath({ path: `$[?@.a == '\\' || ${atInner}]`, json: [[1]], filterMode: "rfc" }),
      (error: unknown) => error instanceof ParseError && !(error instanceof RangeError),
      `unterminated quote ${n}`
    );
  }
});

/**
 * A filter nested `levels` deep through groups, `!`, function calls and `@`/`$` queries,
 * built from the inside out. No `(` follows `[?` directly, where the parser strips it.
 */
function mixedNesting(levels: number): string {
  const kinds: { open: string; close: string; cost: number }[] = [
    { open: "(", close: ")", cost: 1 },
    { open: "!(", close: ")", cost: 2 },
    { open: "@[?", close: "]", cost: 1 },
    { open: "count(@[?", close: "]) >= 0", cost: 2 },
    { open: "$[?", close: "]", cost: 1 }
  ];
  const cycle = kinds.reduce((sum, kind) => sum + kind.cost, 0);
  let body = "@.a";
  let total = 0;
  // Single groups innermost until the rest is whole cycles.
  while ((levels - total) % cycle !== 0) {
    body = `(${body})`;
    total += 1;
  }
  while (total < levels) {
    for (const kind of kinds) {
      body = `${kind.open}${body}${kind.close}`;
      total += kind.cost;
    }
  }
  assert.equal(total, levels);
  return `$[?${body}]`;
}

test("filter nesting: groups, !, calls and @/$ queries count the same at any level", () => {
  const rfc = (path: string) => JSONPath({ path, json: [{ a: 1 }], filterMode: "rfc" });
  assert.doesNotThrow(() => rfc(mixedNesting(63)));
  assert.doesNotThrow(() => rfc(mixedNesting(64)));
  assertNestingRefused(mixedNesting(65), [{ a: 1 }], "mixed 65");
  assertNestingRefused(mixedNesting(70), [{ a: 1 }], "mixed 70");
  // A bracketed selector is not a level: the outermost filter, 64 nested ones and ['a'].
  assert.doesNotThrow(() => rfc(`$${"[?@".repeat(65)}['a']${"]".repeat(65)}`));
  // Function arguments: a filter inside count() or match() is one more level. (count(),
  // not length(): RFC 9535 allows only singular queries in length(), and this one is not.)
  const inArgs = (levels: number, call: (inner: string) => string) =>
    `$[?${"@[?".repeat(levels)}${call("@[?@.a]")}${"]".repeat(levels)}]`;
  const count = (inner: string) => `count(${inner}.b) == 1`;
  const match = (inner: string) => `match(${inner}.b, 'x')`;
  for (const call of [count, match]) {
    // The queries, the call and its query: levels + 2.
    assert.doesNotThrow(() => rfc(inArgs(62, call)));
    assertNestingRefused(inArgs(63, call), [{ a: 1 }], `call ${call.name}`);
  }
});

test("filter nesting: the same query text is judged by its own level, also when cached", () => {
  const inner = "$[?@[?@.a]]"; // two levels
  const nestedIn = (levels: number) => `$[?${"@[?".repeat(levels)}${inner}${"]".repeat(levels)}]`;
  const run = (path: string) => JSONPath({ path, json: [{ a: 1 }], filterMode: "rfc" });
  for (let round = 0; round < 2; round += 1) {
    assert.doesNotThrow(() => run(inner));
    assert.doesNotThrow(() => run(nestedIn(62))); // 62 + 2 = 64
    assertNestingRefused(nestedIn(63), [{ a: 1 }], `round ${round}`);
    assert.doesNotThrow(() => run(inner));
  }
  // The regex policy walks nested queries too.
  const regexInner = "$[?@[?match(@.a, 'x')]]";
  const regexNested = (levels: number) => `$[?${"@[?".repeat(levels)}${regexInner}${"]".repeat(levels)}]`;
  for (let round = 0; round < 2; round += 1) {
    assert.doesNotThrow(() => run(regexInner));
    assert.doesNotThrow(() => run(regexNested(61))); // 61 + 2 + the call = 64
    assertNestingRefused(regexNested(62), [{ a: 1 }], `regex round ${round}`);
  }
});

test("filter nesting: the regex policy and the evaluation parse a query once", () => {
  const body = Array(2000).fill("@.a").join(" && ");
  for (const root of ["@", "$"]) {
    const path = `$[?${`${root}[?`.repeat(63)}match(@.a, 'x') && ${body}${"]".repeat(63)}]`;
    filterParseWork.units = 0;
    assert.deepEqual(JSONPath({ path, json: [1], filterMode: "rfc" }), []);
    assert.ok(filterParseWork.units <= 130 * path.length + 1000, `${root}: ${filterParseWork.units} for ${path.length}`);
  }
});

test("filter nesting: parse work stays linear for hidden deep nesting", () => {
  const n = 5000;
  const inner = `${"@[?".repeat(n)}@${"]".repeat(n)}`;
  for (const path of [
    `$[?@.\`\\' == 1 || ${inner} || 'x' == 'x']`,
    `$[?@.\`\\' == 1 || ${"$[?".repeat(n)}@${"]".repeat(n)} || 'x' == 'x']`,
    // match() makes the regex policy read the query too: it shares the parse.
    `$[?match(@.a, 'x') || ${inner}]`
  ]) {
    filterParseWork.units = 0;
    assert.throws(() => JSONPath({ path, json: [[1]], filterMode: "rfc" }), ParseError);
    assert.ok(filterParseWork.units <= 130 * path.length + 1000, `${filterParseWork.units} for ${path.length}`);
  }
});
