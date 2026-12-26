import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath, querySync } from "../../src/index.js";

// filterMode 'rfc' takes only RFC 9535 filter syntax. Filters that use a jsonpath-plus
// extension are refused with a syntax error instead of being read with the lax parser
// (`@path` as `@.path` and so on).

const json = {
  a: [
    1,
    { b: [1, 2], path: "p", parent: "q", property: "r", parentProperty: "s", root: "t", x: 1, s: "ab" },
    2
  ],
  name: { x: 1 }
};

const typeSelectors = [
  "null",
  "boolean",
  "number",
  "string",
  "array",
  "object",
  "integer",
  "scalar",
  "undefined",
  "function",
  "nonFinite",
  "other"
];

const refused: Array<[string, string]> = [
  ["@path", "$.a[?(@path == 'p')]"],
  ["@path bare", "$.a[?@path]"],
  ["@parent", "$.a[?(@parent == 'q')]"],
  ["@property", "$.a[?(@property == 'r')]"],
  ["@parentProperty", "$.a[?(@parentProperty == 's')]"],
  ["@root", "$.a[?(@root == 't')]"],
  ["$name", "$.a[?($name.x == 1)]"],
  ["^", "$.a[?(@.b^ == 1)]"],
  ["~", "$.a[?(@.b~ == 'b')]"],
  ["backtick name", "$.a[?(@.`x == 1)]"],
  ["script", "$.a[?(@.b[(@.length-1)] == 2)]"],
  ["nested @path", "$.a[?@.b[?@path]]"],
  ["nested @root", "$.a[?@.b[?@root]]"],
  ...typeSelectors.map((name): [string, string] => [`type selector ${name}`, `$.a[?(@.b@${name}())]`]),
  ...typeSelectors.map((name): [string, string] => [`type selector ${name} as query`, `$.a[?(@${name}())]`])
];

function assertRefused(label: string, run: () => unknown): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof Error, label);
    assert.equal(error.name, "ParseError", `${label}: ${error.message}`);
    assert.match(error.message, /not RFC 9535 filter syntax/, label);
    return true;
  });
}

test("filterMode 'rfc' refuses each non-RFC filter form", () => {
  for (const [label, query] of refused) {
    assertRefused(`${label}: ${query}`, () => JSONPath({ path: query, json, filterMode: "rfc" }));
  }
});

test("filterMode 'rfc': ignoreEvalErrors does not hide the refusal", () => {
  for (const [label, query] of refused) {
    assertRefused(`${label}: ${query}`, () =>
      JSONPath({ path: query, json, filterMode: "rfc", ignoreEvalErrors: true })
    );
  }
});

test("filterMode 'rfc' refuses for every result type and entry point", async () => {
  const query = "$.a[?(@path == 'p')]";
  for (const resultType of ["value", "path", "pointer", "parent", "parentProperty", "all"] as const) {
    assertRefused(resultType, () => JSONPath({ path: query, json, filterMode: "rfc", resultType }));
  }
  assertRefused("querySync", () => querySync(query, json, { filterMode: "rfc" }));
  assertRefused("querySync cached", () => querySync(query, json, { filterMode: "rfc", enableCache: true }));
  await assert.rejects(JSONPath.query(query, json, { filterMode: "rfc" }), /not RFC 9535 filter syntax/);
});

test("filterMode 'rfc' refuses before any target is visited", () => {
  let visited = 0;
  assertRefused("callback", () =>
    JSONPath({
      path: "$.a[?(@path == 'p')]",
      json,
      filterMode: "rfc",
      callback: () => {
        visited += 1;
      }
    })
  );
  assert.equal(visited, 0);
});

test("filterMode 'rfc': a filter that does not parse gets the same message with its reason", () => {
  assert.throws(
    () => JSONPath({ path: "$.a[?(@ === 1)]", json, filterMode: "rfc" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /not RFC 9535 filter syntax/);
      assert.match(error.message, /: .+/);
      return true;
    }
  );
});

test("filterMode 'rfc': the quoted filter text is capped", () => {
  const long = `@.${"x".repeat(500)}@string()`;
  assert.throws(
    () => JSONPath({ path: `$.a[?${long}]`, json, filterMode: "rfc" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /not RFC 9535 filter syntax/);
      assert.ok(error.message.length < 400, `message length ${error.message.length}`);
      return true;
    }
  );
});

test("filterMode 'rfc': an invalid inner filter is refused with its outer filter, also when no node reaches it", () => {
  for (const query of ["$[?@.a[?length(@.*) == 1]]", "$[?@[?@[?'a']]]"]) {
    assertRefused(query, () => JSONPath({ path: query, json: [1, 2], filterMode: "rfc" }));
  }
});

test("filterMode 'rfc': a filter that is never reached does not throw", () => {
  assert.deepStrictEqual(JSONPath({ path: "$.missing[?@path]", json, filterMode: "rfc" }), []);
});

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

test("filterMode 'rfc': standard filters keep their results", () => {
  const rfc = (query: string, resultType: "value" | "path" = "value") =>
    JSONPath({ path: query, json: books, filterMode: "rfc", resultType });
  assert.deepStrictEqual(rfc("$..book[?(@.price < 10)].author"), ["Nigel", "Herman"]);
  assert.deepStrictEqual(rfc("$..book[?@.isbn].author"), ["Herman"]);
  assert.deepStrictEqual(rfc("$..book[?!@.isbn].author"), ["Nigel", "Evelyn"]);
  assert.deepStrictEqual(rfc("$..book[?@.category == 'fiction' && @.price > 10].author"), ["Evelyn"]);
  assert.deepStrictEqual(rfc("$..book[?@.price < $.store.bicycle.price].author"), ["Nigel", "Evelyn", "Herman"]);
  assert.deepStrictEqual(rfc("$..book[?length(@.author) == 5]", "path"), ["$['store']['book'][0]"]);
  assert.deepStrictEqual(rfc("$..book[?count(@.*) > 3].author"), ["Herman"]);
  assert.deepStrictEqual(rfc("$..book[?value(@.author) == 'Nigel'].price"), [8.95]);
  assert.deepStrictEqual(rfc("$..book[?match(@.author, 'H.*')].author"), ["Herman"]);
  assert.deepStrictEqual(rfc("$..book[?search(@.author, 'v')].author"), ["Evelyn"]);
  assert.deepStrictEqual(rfc("$.store[?@.color == 'red'].price"), [19.95]);
  assert.deepStrictEqual(rfc("$.store.book[?@['price'] > 9].author"), ["Evelyn"]);
  // Member names that only look like the refused forms stay standard.
  assert.deepStrictEqual(JSONPath({ path: "$.a[?@.path == 'p'].root", json, filterMode: "rfc" }), ["t"]);
  assert.deepStrictEqual(JSONPath({ path: "$.a[?@['parent'] == 'q'].x", json, filterMode: "rfc" }), [1]);
  assert.deepStrictEqual(JSONPath({ path: "$.a[?@.b[?@ == 2]].x", json, filterMode: "rfc" }), [1]);
});

test("filterMode 'rfc' and ignoreEvalErrors: standard filters keep their results", () => {
  assert.deepStrictEqual(
    JSONPath({ path: "$..book[?(@.price < 10)].author", json: books, filterMode: "rfc", ignoreEvalErrors: true }),
    ["Nigel", "Herman"]
  );
});

test("the default filter mode is unchanged for non-RFC filters", () => {
  // With eval off they are refused as before; with eval 'safe' they run as JavaScript-style filters.
  assert.throws(() => JSONPath({ path: "$.a[?(@path)]", json }), /Evaluation is disabled/);
  assert.deepStrictEqual(
    JSONPath({ path: "$.a[?(@property == 1)]", json, eval: "safe" }),
    [{ b: [1, 2], path: "p", parent: "q", property: "r", parentProperty: "s", root: "t", x: 1, s: "ab" }]
  );
});

// RFC 9535 blank space is only space, tab, line feed and carriage return. The parsers
// skip any whitespace, so other blanks must make a filter non-standard.
const nonRfcBlanks: Array<[string, string]> = [
  ["U+00A0", "\u00a0"],
  ["U+2028", "\u2028"],
  ["U+3000", "\u3000"],
  ["U+FEFF", "\ufeff"]
];

const blankDoc = { a: [{ x: 1, s: "a\u00a0b", b: [1, 2] }, { x: 2 }] };

function blankPlacements(blank: string): string[] {
  return [
    `$.a[?@${blank}.x==1]`,
    `$.a[?@.x${blank}==1]`,
    `$.a[?@.x==${blank}1]`,
    `$.a[${blank}?@.x==1]`,
    `$.a[?@.x==1${blank}]`,
    `$.a[?(${blank}@.x==1)]`,
    `$.a[?@.b[?@${blank}== 2]]`,
    `$.a[?length(@.s)${blank}== 3]`
  ];
}

test("filterMode 'rfc' refuses blanks that RFC 9535 does not allow", () => {
  for (const [name, blank] of nonRfcBlanks) {
    for (const query of blankPlacements(blank)) {
      const label = `${name}: ${JSON.stringify(query)}`;
      assertRefused(label, () => JSONPath({ path: query, json: blankDoc, filterMode: "rfc" }));
      assertRefused(label, () => JSONPath({ path: query, json: blankDoc, filterMode: "rfc", ignoreEvalErrors: true }));
    }
  }
});

test("default options: a filter with such a blank is not standard and needs eval", () => {
  for (const [name, blank] of nonRfcBlanks) {
    assert.throws(() => JSONPath({ path: `$.a[?@${blank}.x==1]`, json: blankDoc }), /Evaluation is disabled/, name);
  }
});

test("RFC 9535 blanks and blanks inside string literals stay standard", () => {
  for (const blank of [" ", "\t", "\n", "\r"]) {
    const query = `$.a[?${blank}@.x${blank}==${blank}1${blank}].x`;
    assert.deepStrictEqual(JSONPath({ path: query, json: blankDoc, filterMode: "rfc" }), [1], JSON.stringify(blank));
    assert.deepStrictEqual(JSONPath({ path: query, json: blankDoc }), [1], JSON.stringify(blank));
  }
  for (const [name, blank] of nonRfcBlanks) {
    const query = `$.a[?@.s == 'a${blank}b' || @.s == "a${blank}b"].x`;
    const expected = blank === "\u00a0" ? [1] : [];
    assert.deepStrictEqual(JSONPath({ path: query, json: blankDoc, filterMode: "rfc" }), expected, name);
    assert.deepStrictEqual(JSONPath({ path: query, json: blankDoc }), expected, name);
  }
});

test("a non-RFC blank does not change what the match()/search() pattern check sees", () => {
  // The path selects nothing, so only the check before evaluation can refuse it, as before.
  for (const [name, blank] of nonRfcBlanks) {
    for (const query of [`$.missing[?match(@.s,${blank}@.p)]`, `$.missing[?(@.x[?!search(@.a,${blank}@) && @])]`]) {
      assert.throws(() => JSONPath({ path: query, json: {} }), /allowDynamicRegex/, `${name}: ${JSON.stringify(query)}`);
      assert.throws(() => JSONPath({ path: query, json: {}, filterMode: "rfc" }), /allowDynamicRegex/, `${name} rfc`);
    }
  }
});

test("maxWork: the refusal comes before evaluation and costs no work", () => {
  // A wide document and the smallest budget: a filter that ran would end in a limit error.
  const wide = { a: Array.from({ length: 2000 }, (_, i) => ({ x: i, b: [i, i + 1] })) };
  assert.throws(
    () => JSONPath({ path: "$.a[?@.b[?@ > 0]]", json: wide, filterMode: "rfc", maxWork: 1 }),
    (error: unknown) => error instanceof Error && error.name === "JSONPathLimitError"
  );
  for (const query of ["$.a[?@.b[?@path]]", "$.a[?@\u00a0.x == 1]", "$.a[?@.b[?@.x ? 1 : 0]]"]) {
    for (const ignoreEvalErrors of [false, true]) {
      assertRefused(`${JSON.stringify(query)} ignore=${ignoreEvalErrors}`, () =>
        JSONPath({ path: query, json: wide, filterMode: "rfc", maxWork: 1, ignoreEvalErrors })
      );
    }
  }
});

// RFC 9535 selector lists that hold a filter, inside a filter's query: the path parser
// reads them as one path per selector, as at the top level.
const listDoc = { a: [{ x: 1, b: [{ c: 1, x: 1 }, { y: 2 }] }, { x: 2, b: [{ c: 2 }] }] };

test("selector lists with filters inside a filter's query stay standard", () => {
  const cases: Array<[string, unknown[]]> = [
    ["$.a[?@.b[?@.x,?@.y]].x", [1]],
    ["$.a[?count(@.b[?@.x,?@.y])==2].x", [1]],
    ["$.a[?@.b[0,?@.y]].x", [1, 2]],
    ["$.a[?@.b[?@.c, 1]].x", [1, 2]],
    ["$.a[?count(@.b[?@.y, ?@.c])==1].x", [2]],
    ["$.a[?@.b[?@.q, ?@.r]].x", []]
  ];
  for (const [query, expected] of cases) {
    assert.deepStrictEqual(JSONPath({ path: query, json: listDoc, filterMode: "rfc" }), expected, `rfc ${query}`);
    assert.deepStrictEqual(JSONPath({ path: query, json: listDoc }), expected, `default ${query}`);
  }
});

test("a non-RFC member of such a list is still refused", () => {
  for (const query of [
    "$.a[?@.b[?@.x,?@path]]",
    "$.a[?@.b[?@.x,?@.y^]]",
    "$.a[?@.b[?@.x,`y]]",
    "$.a[?count(@.b[0,?@root])==1]",
    "$.a[?@.b[?@.x,?@.c[?@parent]]]"
  ]) {
    assertRefused(query, () => JSONPath({ path: query, json: listDoc, filterMode: "rfc" }));
    assert.throws(() => JSONPath({ path: query, json: listDoc }), /Evaluation is disabled/, query);
  }
});

test("the refusal of a filter that parses gives no position", () => {
  assert.throws(
    () => JSONPath({ path: "$.a[?@path]", json: listDoc, filterMode: "rfc" }),
    (error: unknown) => error instanceof Error && !/\(at \d+\)/.test(error.message)
  );
});
