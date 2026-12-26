import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSONPath, querySync } from "../../src/index.js";

// With eval off (the default), standard RFC 9535 filters run as in filterMode 'rfc';
// any other filter is refused as before.

const books = {
  store: {
    book: [
      { category: "reference", author: "Nigel", price: 8.95 },
      { category: "fiction", author: "Evelyn", price: 12.99 },
      { category: "fiction", author: "Herman", price: 8.99, isbn: "0-553-21311-3" }
    ],
    bicycle: { color: "red", price: 19.95 }
  }
};

type Outcome = { values: unknown; paths: unknown } | { error: string };

function outcome(pathText: string, json: unknown, options: Record<string, unknown> = {}): Outcome {
  try {
    const values = JSONPath({ ...options, path: pathText, json, resultType: "value", wrap: true });
    const paths = JSONPath({ ...options, path: pathText, json, resultType: "path", wrap: true });
    return { values, paths };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

test("default options: standard filters return their RFC 9535 results", () => {
  assert.deepStrictEqual(JSONPath({ path: "$.a[?@ == 1]", json: { a: [1, 2, 1] } }), [1, 1]);
  assert.deepStrictEqual(JSONPath({ path: "$..book[?(@.price < 10)].author", json: books }), [
    "Nigel",
    "Herman"
  ]);
  assert.deepStrictEqual(JSONPath({ path: "$..book[?@.isbn].author", json: books }), ["Herman"]);
  assert.deepStrictEqual(
    JSONPath({ path: "$..book[?@.category == 'fiction' && @.price > 10].author", json: books }),
    ["Evelyn"]
  );
  assert.deepStrictEqual(
    JSONPath({ path: "$..book[?length(@.author) == 5]", json: books, resultType: "path" }),
    ["$['store']['book'][0]"]
  );
});

test("default options equal filterMode 'rfc' for standard filters, values and paths", () => {
  const queries = [
    "$..book[?(@.price < 10)]",
    "$..book[?@.price >= 8.99]",
    "$..book[?!@.isbn]",
    "$..book[?count(@.*) > 3]",
    "$..book[?value(@.author) == 'Nigel']",
    "$..book[?match(@.author, 'H.*')]",
    "$..book[?search(@.author, 'v')]",
    "$..book[?@.price < $.store.bicycle.price]",
    "$.store[?@.color]",
    "$..[?@.price > 10]",
    "$.store.book[?@.author == 'Nigel' || (@.price > 12 && @.category == 'fiction')].author"
  ];
  for (const query of queries) {
    const rfc = outcome(query, books, { filterMode: "rfc" });
    assert.ok(!("error" in rfc), `${query}: ${JSON.stringify(rfc)}`);
    assert.deepStrictEqual(outcome(query, books), rfc, query);
    assert.deepStrictEqual(outcome(query, books, { filterMode: "jsonpath" }), rfc, query);
    assert.deepStrictEqual(outcome(query, books, { eval: false }), rfc, query);
  }
});

test("filters inside filters run the same way", () => {
  const json = { groups: [{ items: [1, 5] }, { items: [0] }, { items: [7, 9] }] };
  const query = "$.groups[?@.items[?@ > 4]]";
  assert.deepStrictEqual(outcome(query, json), outcome(query, json, { filterMode: "rfc" }));
  assert.deepStrictEqual(JSONPath({ path: query, json }), [{ items: [1, 5] }, { items: [7, 9] }]);
  // querySync and the result cache take the same path.
  assert.deepStrictEqual(querySync(query, json), [{ items: [1, 5] }, { items: [7, 9] }]);
  assert.deepStrictEqual(querySync(query, json, { enableCache: true }), [{ items: [1, 5] }, { items: [7, 9] }]);
});

const javascriptOnly = [
  "$.a[?(@ === 1)]",
  "$.a[?(@ !== 1)]",
  "$.a[?(@path == \"$['a'][0]\")]",
  "$.a[?(@parent.length > 1)]",
  "$.a[?(@property == 0)]",
  "$.a[?(@parentProperty == 'a')]",
  "$.a[?(@root.a)]",
  "$.a[?(@.name.startsWith('x'))]",
  "$.a[?(foo(@))]",
  "$.a[?(@ > limit)]",
  "$.a[?($x == 1)]",
  "$.a[?(@.b[(@.length-1)] == 1)]",
  "$.a[?(@.b^ == 1)]",
  "$.a[?(@.b~ == 'b')]",
  "$.a[?(@.`b == 1)]",
  "$.a[?(@.b[?(@path)])]",
  "$.a[?(@number())]",
  "$.a[?(@.b[?(@string())])]",
  "$.a[?(@.b[?(@^ == 1)])]",
  "$.a[?(@.b[?@root])]",
  "$.a[?($name.x == 1)]",
  "$.a[?($.a[(@.length-1)] == 2)]",
  "$.a[?(@.x == 1 ? true : false)]"
];

test("JavaScript-style filters are still refused with eval off", () => {
  const json = { a: [1, { b: [1, 2], name: "xy", x: 1 }, 2] };
  for (const query of javascriptOnly) {
    assert.throws(() => JSONPath({ path: query, json }), (error: unknown) => {
      assert.ok(error instanceof Error, query);
      assert.match(error.message, /Evaluation is disabled \(eval: false\)/, query);
      return true;
    });
  }
});

test("the refusal points at eval and filterMode 'rfc'", () => {
  assert.throws(() => JSONPath({ path: "$.a[?(@path)]", json: { a: [1] } }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /not a standard RFC 9535 filter/);
    assert.match(error.message, /eval to 'safe'/);
    assert.match(error.message, /filterMode 'rfc'/);
    return true;
  });
});

test("ignoreEvalErrors with eval off: standard filters match, others give nothing", () => {
  const json = { a: [1, 2, 1] };
  assert.deepStrictEqual(JSONPath({ path: "$.a[?@ == 1]", json, ignoreEvalErrors: true }), [1, 1]);
  assert.deepStrictEqual(JSONPath({ path: "$.a[?(@ === 1)]", json, ignoreEvalErrors: true }), []);
  assert.deepStrictEqual(JSONPath({ path: "$.a[?(@path)]", json, ignoreEvalErrors: true }), []);
});

test("a filter over a value with no members gives nothing, as before", () => {
  assert.deepStrictEqual(JSONPath({ path: "$.a[?(@path)]", json: { a: 3 } }), []);
  assert.deepStrictEqual(JSONPath({ path: "$.a[?@ == 1]", json: { a: 3 } }), []);
});

test("preventEval still refuses every filter", () => {
  for (const query of ["$.a[?@ == 1]", "$.a[?(@ === 1)]"]) {
    assert.throws(() => JSONPath({ path: query, json: { a: [1] }, preventEval: true }), {
      message: /preventEval/
    });
  }
});

test("filterMode 'xpath' with eval off still needs eval", () => {
  assert.throws(() => JSONPath({ path: "$.a[?@ == 1]", json: { a: [1] }, filterMode: "xpath" }), {
    message: /Evaluation is disabled/
  });
});

test("eval 'safe' and 'native' keep their JavaScript-style meaning", () => {
  // `@.length` is the array length in JavaScript-style filters, a member name in RFC 9535.
  const json = { a: [[1, 2], [1], { length: 5 }] };
  const query = "$.a[?(@.length > 1)]";
  assert.deepStrictEqual(JSONPath({ path: query, json, eval: "native" }), [[1, 2], { length: 5 }]);
  assert.deepStrictEqual(JSONPath({ path: query, json, eval: "safe" }), [[1, 2], { length: 5 }]);
  assert.deepStrictEqual(JSONPath({ path: query, json }), [{ length: 5 }]);
});

test("match() and search() take literal patterns, as in filterMode 'rfc'", () => {
  const json = { items: [{ s: "abc", p: "a.*" }] };
  assert.throws(() => JSONPath({ path: "$.items[?match(@.s, @.p)]", json }), { message: /allowDynamicRegex/ });
  assert.throws(() => JSONPath({ path: "$.items[?search(@.s, $.items[0].p)]", json }), {
    message: /allowDynamicRegex/
  });
  assert.deepStrictEqual(JSONPath({ path: "$.items[?match(@.s, @.p)]", json, allowDynamicRegex: true }), json.items);
  assert.deepStrictEqual(JSONPath({ path: "$.items[?match(@.s, 'a.*')]", json }), json.items);
  // A filter that is not standard is not read as one by the check either.
  assert.throws(() => JSONPath({ path: "$.items[?(@path && match(@.s, @.p))]", json }), {
    message: /Evaluation is disabled/
  });
});

test("the nesting cap holds: deeper filters are refused, never a RangeError", () => {
  const json = { a: [1, 2] };
  const deep = (levels: number) => `$.a[?${"(".repeat(levels)}@ == 1${")".repeat(levels)}]`;
  assert.deepStrictEqual(JSONPath({ path: deep(60), json }), [1]);
  for (const levels of [70, 5000]) {
    assert.throws(() => JSONPath({ path: deep(levels), json }), (error: unknown) => {
      assert.ok(!(error instanceof RangeError), `${levels}: RangeError`);
      assert.match((error as Error).message, /Evaluation is disabled|nesting/);
      return true;
    });
  }
  // Nested queries: each filter inside a query adds a level.
  const nested = (levels: number) => {
    let inner = "@ == 1";
    for (let i = 0; i < levels; i += 1) {
      inner = `@[?${inner}]`;
    }
    return `$.a[?${inner}]`;
  };
  assert.doesNotThrow(() => JSONPath({ path: nested(30), json }));
  assert.throws(() => JSONPath({ path: nested(80), json }), (error: unknown) => {
    assert.ok(!(error instanceof RangeError));
    return true;
  });
  assert.deepStrictEqual(JSONPath({ path: deep(70), json, ignoreEvalErrors: true }), []);
});

test("RFC 9535 compliance suite: filter cases give the filterMode 'rfc' results with default options", async () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const cts = JSON.parse(await readFile(path.resolve(__dirname, "../../../../bench/cts.json"), "utf8")) as {
    tests: Array<{ name: string; selector: string; document?: unknown; invalid_selector?: boolean }>;
  };
  let compared = 0;
  const failures: string[] = [];
  for (const entry of cts.tests) {
    if (entry.invalid_selector || !entry.selector.includes("?")) {
      continue;
    }
    const rfc = outcome(entry.selector, entry.document, { filterMode: "rfc" });
    const byDefault = outcome(entry.selector, entry.document);
    compared += 1;
    if (JSON.stringify(rfc) !== JSON.stringify(byDefault)) {
      failures.push(`${entry.name}: rfc ${JSON.stringify(rfc).slice(0, 120)} default ${JSON.stringify(byDefault).slice(0, 120)}`);
    }
  }
  assert.ok(compared > 200, `only ${compared} filter cases`);
  assert.deepStrictEqual(failures, []);
});
