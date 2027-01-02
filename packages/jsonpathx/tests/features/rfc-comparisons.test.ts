import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath, querySync, set } from "../../src/index.js";

// Comparisons in filters run by the RFC 9535 evaluator (default options with a standard
// filter, and filterMode 'rfc') follow RFC 9535 section 2.3.5.2.2:
//
// - When either side is an empty nodelist or Nothing, `==` is true only if the other side is
//   also empty or Nothing, and `<` is false.
// - Otherwise each side is its value: `==` is true for numbers that are mathematically equal
//   (so 0 == -0), equal primitives, and arrays or objects with equal members; `<` is true only
//   between two numbers or two strings (strings ordered by Unicode scalar value).
// - `a != b` is `!(a == b)`, `a <= b` is `a < b || a == b`, `a > b` is `b < a` and `a >= b` is
//   `b < a || a == b`.
//
// RFC 9535 section 2.4.4: length() of a value that is not a string, array or object is Nothing.
//
// The truth table below compares every operand class with every other under the six
// operators. Its expected values come from `reference`, which implements the rules above
// directly, not from the library.

type Operand = { nothing: true } | { nothing: false; value: unknown };

const NOTHING: Operand = { nothing: true };
const value = (v: unknown): Operand => ({ nothing: false, value: v });

function deepEqual(a: unknown, b: unknown): boolean {
  if (typeof a === "number" && typeof b === "number") {
    return a === b;
  }
  if (a === null || b === null) {
    return a === b;
  }
  if (typeof a !== typeof b) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === "object") {
    const aRecord = a as Record<string, unknown>;
    const bRecord = b as Record<string, unknown>;
    const aKeys = Object.keys(aRecord);
    if (aKeys.length !== Object.keys(bRecord).length) {
      return false;
    }
    return aKeys.every((key) => Object.hasOwn(bRecord, key) && deepEqual(aRecord[key], bRecord[key]));
  }
  return a === b;
}

function compareScalarValues(a: string, b: string): number {
  const left = Array.from(a, (char) => char.codePointAt(0) as number);
  const right = Array.from(b, (char) => char.codePointAt(0) as number);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] !== right[i]) {
      return left[i] - right[i];
    }
  }
  return left.length - right.length;
}

function equal(a: Operand, b: Operand): boolean {
  if (a.nothing || b.nothing) {
    return a.nothing && b.nothing;
  }
  return deepEqual(a.value, b.value);
}

function less(a: Operand, b: Operand): boolean {
  if (a.nothing || b.nothing) {
    return false;
  }
  if (typeof a.value === "number" && typeof b.value === "number") {
    return a.value < b.value;
  }
  if (typeof a.value === "string" && typeof b.value === "string") {
    return compareScalarValues(a.value, b.value) < 0;
  }
  return false;
}

const operators = ["==", "!=", "<", "<=", ">", ">="] as const;
type Operator = (typeof operators)[number];

function reference(operator: Operator, a: Operand, b: Operand): boolean {
  switch (operator) {
    case "==":
      return equal(a, b);
    case "!=":
      return !equal(a, b);
    case "<":
      return less(a, b);
    case "<=":
      return less(a, b) || equal(a, b);
    case ">":
      return less(b, a);
    case ">=":
      return less(b, a) || equal(a, b);
  }
}

// The single element every truth table filter runs on; each member holds one value class.
const element = {
  nul: null,
  f: false,
  t: true,
  z: 0,
  nz: -0,
  one: 1,
  es: "",
  s0: "0",
  arr: [],
  obj: {},
  pair: [1, 2]
};

// Each operand class with every spelling that yields it.
const classes: Array<{ name: string; operand: Operand; spellings: string[] }> = [
  { name: "Nothing (absent member)", operand: NOTHING, spellings: ["@.missing", "@['missing']", "$.missing"] },
  { name: "Nothing (empty query)", operand: NOTHING, spellings: ["@[7]", "@.arr[0]", "@.z.x", "$[5]"] },
  {
    name: "Nothing (function)",
    operand: NOTHING,
    spellings: [
      "value(@.missing)",
      "value(@.pair[*])",
      "length(@.z)",
      "length(@.t)",
      "length(@.nul)",
      "length(@.missing)"
    ]
  },
  { name: "null", operand: value(null), spellings: ["null", "@.nul"] },
  { name: "false", operand: value(false), spellings: ["false", "@.f"] },
  { name: "true", operand: value(true), spellings: ["true", "@.t"] },
  { name: "0", operand: value(0), spellings: ["0", "@.z", "count(@.missing)", "length(@.es)"] },
  { name: "-0", operand: value(-0), spellings: ["-0", "@.nz"] },
  { name: "1", operand: value(1), spellings: ["1", "@.one", "value(@.one)"] },
  { name: '""', operand: value(""), spellings: ["''", "@.es"] },
  { name: '"0"', operand: value("0"), spellings: ["'0'", "@.s0"] },
  { name: "[]", operand: value([]), spellings: ["@.arr"] },
  { name: "{}", operand: value({}), spellings: ["@.obj"] }
];

const rfcModes: Array<[string, Record<string, unknown>]> = [
  ["default options", {}],
  ["filterMode 'rfc'", { filterMode: "rfc" }],
  ["filterMode 'rfc' with eval 'safe'", { filterMode: "rfc", eval: "safe" }]
];

function matches(query: string, json: unknown, options: Record<string, unknown>): boolean {
  const result = JSONPath({ ...options, path: query, json: [json], resultType: "value", wrap: true }) as unknown[];
  return result.length === 1;
}

for (const [modeName, options] of rfcModes) {
  test(`truth table: every operand class against every other, ${modeName}`, () => {
    const wrong: string[] = [];
    let cells = 0;
    let queries = 0;
    for (const left of classes) {
      for (const right of classes) {
        for (const operator of operators) {
          cells += 1;
          const expected = reference(operator, left.operand, right.operand);
          const failing: string[] = [];
          for (const leftText of left.spellings) {
            for (const rightText of right.spellings) {
              queries += 1;
              const query = `$[?${leftText} ${operator} ${rightText}]`;
              if (matches(query, element, options) !== expected) {
                failing.push(query);
              }
            }
          }
          if (failing.length > 0) {
            wrong.push(`${left.name} ${operator} ${right.name}: expected ${expected} (${failing.join(", ")})`);
          }
        }
      }
    }
    assert.equal(cells, 1014);
    assert.equal(queries, 6936);
    assert.equal(wrong.length, 0, `${wrong.length} wrong:\n${wrong.join("\n")}`);
  });
}

test("the reference agrees with the comparison examples of RFC 9535 section 2.3.5.3", () => {
  const obj = value({ x: "y" });
  const arr = value([2, 3]);
  assert.equal(reference("==", NOTHING, NOTHING), true);
  assert.equal(reference("<=", NOTHING, NOTHING), true);
  assert.equal(reference("!=", NOTHING, value("g")), true);
  assert.equal(reference("<=", obj, obj), true);
  assert.equal(reference("<=", obj, arr), false);
  assert.equal(reference(">=", value(1), arr), false);
  assert.equal(reference("<=", value(true), value(true)), true);
  assert.equal(reference(">", value(true), value(true)), false);
  assert.equal(reference("<", value(""), value("a")), true);
  assert.equal(reference("<", value("\uFFFF"), value("\u{10000}")), true);
});

// RFC 9535 section 2.3.5.3, Table 11: each comparison with its result on this document.
const rfcExampleDocument = { obj: { x: "y" }, arr: [2, 3] };
const rfcExamples: Array<[string, boolean]> = [
  ["$.absent1 == $.absent2", true],
  ["$.absent1 <= $.absent2", true],
  ["$.absent == 'g'", false],
  ["$.absent1 != $.absent2", false],
  ["$.absent != 'g'", true],
  ["1 <= 2", true],
  ["1 > 2", false],
  ["13 == '13'", false],
  ["'a' <= 'b'", true],
  ["'a' > 'b'", false],
  ["$.obj == $.arr", false],
  ["$.obj != $.arr", true],
  ["$.obj == $.obj", true],
  ["$.obj != $.obj", false],
  ["$.arr == $.arr", true],
  ["$.arr != $.arr", false],
  ["$.obj == 17", false],
  ["$.obj != 17", true],
  ["$.obj <= $.arr", false],
  ["$.obj < $.arr", false],
  ["$.obj <= $.obj", true],
  ["$.arr <= $.arr", true],
  ["1 <= $.arr", false],
  ["1 >= $.arr", false],
  ["1 > $.arr", false],
  ["1 < $.arr", false],
  ["true <= true", true],
  ["true > true", false]
];

for (const [modeName, options] of rfcModes) {
  test(`RFC 9535 comparison examples, ${modeName}`, () => {
    const wrong: string[] = [];
    for (const [comparison, expected] of rfcExamples) {
      // The filter runs on both members of the root; a true comparison selects both.
      const result = JSONPath({ ...options, path: `$[?${comparison}]`, json: rfcExampleDocument, wrap: true }) as unknown[];
      const got = result.length === 2 ? true : result.length === 0 ? false : `${result.length} results`;
      if (got !== expected) {
        wrong.push(`${comparison}: expected ${expected}, got ${got}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} wrong:\n${wrong.join("\n")}`);
  });
}

const zeroDocument = { a: [1, "s", { y: 0 }, { y: -0 }, { x: 1 }, null, [0], { y: "0" }] };

for (const [modeName, options] of rfcModes) {
  test(`a member compared with 0 matches only elements that have it, ${modeName}`, () => {
    assert.deepEqual(
      JSONPath({ ...options, path: "$.a[?@.y==0]", json: zeroDocument, resultType: "path", wrap: true }),
      ["$['a'][2]", "$['a'][3]"]
    );
    assert.deepEqual(
      JSONPath({ ...options, path: "$.a[?@.y!=0]", json: zeroDocument, resultType: "path", wrap: true }),
      ["$['a'][0]", "$['a'][1]", "$['a'][4]", "$['a'][5]", "$['a'][6]", "$['a'][7]"]
    );
    assert.deepEqual(JSONPath({ ...options, path: "$.a[?0==@.y]", json: zeroDocument, wrap: true }), [
      { y: 0 },
      { y: -0 }
    ]);
  });
}

// Neighbours: the same comparisons reached through logical operators, filters inside
// queries and function results. Each query runs on a one-element array.
const neighbourElement = { z: 0, inner: [{ y: 1 }, { x: 2 }] };
const neighbours: Array<[string, boolean]> = [
  ["$[?!(@.missing == 0)]", true],
  ["$[?!(@.missing != 0)]", false],
  ["$[?@.missing == 0 || @.missing == 1]", false],
  ["$[?@.z == 0 && @.missing != 0]", true],
  ["$[?@.missing == -0 || 0 == @.missing]", false],
  ["$[?null == @.missing]", false],
  ["$[?@.missing == null]", false],
  ["$[?@.missing != null]", true],
  ["$[?@.inner[?@.x == 0]]", false],
  ["$[?@.inner[?@.x != 0]]", true],
  ["$[?count(@.inner[?@.x == 0]) == 0]", true],
  ["$[?count(@.inner[?@.x != 0]) == 2]", true],
  ["$[?value(@.inner[0].x) == 0]", false],
  ["$[?value(@.inner[0].x) != 0]", true],
  ["$[?length(@.z) == 0]", false],
  ["$[?length(@.z) >= 0]", false],
  ["$[?length(@.z) < 1]", false],
  ["$[?length(@.missing) == 0]", false],
  ["$[?length(@.z) == @.missing]", true],
  ["$[?length(@.z) == length(@.missing)]", true],
  ["$[?length(@.z) <= length(@.missing)]", true],
  ["$[?length(@.inner) == 2]", true],
  ["$[?@.missing <= @.other]", true],
  ["$[?@.missing < @.other]", false],
  ["$[?false < true]", false],
  ["$[?true >= false]", false],
  ["$[?@.inner <= @.inner]", true],
  ["$[?@.inner[0] >= @.inner[0]]", true]
];

for (const [modeName, options] of rfcModes) {
  test(`comparisons under !, &&, ||, inside filter queries and on function results, ${modeName}`, () => {
    const wrong: string[] = [];
    for (const [query, expected] of neighbours) {
      if (matches(query, neighbourElement, options) !== expected) {
        wrong.push(`${query}: expected ${expected}`);
      }
    }
    assert.equal(wrong.length, 0, `${wrong.length} wrong:\n${wrong.join("\n")}`);
  });
}

test("querySync and mutation functions compare an absent member the same way", async () => {
  const data = { items: [{ discount: 0 }, { price: 3 }, { discount: 5 }] };
  assert.deepEqual(querySync("$.items[?@.discount == 0]", data, { resultType: "path" }), ["$['items'][0]"]);
  const result = await set(data, "$.items[?@.discount == 0]", { discount: 0, flag: true });
  assert.deepEqual(result.paths, ["$['items'][0]"]);
  assert.deepEqual((result.data as { items: unknown[] }).items, [
    { discount: 0, flag: true },
    { price: 3 },
    { discount: 5 }
  ]);
});

// JavaScript-style filters (eval 'safe' or 'native' with the default filter mode) keep
// JavaScript semantics: `undefined == 0` is false, `false < true` is true.
const javascriptElement = { z: 0, nz: -0, one: 1, t: true, f: false, nul: null, arr: [], es: "", s0: "0" };
const javascriptSample: Array<[string, boolean, boolean]> = [
  // [query, result with eval 'safe', result with eval 'native']
  ["$[?(@.missing == 0)]", false, false],
  ["$[?(@.missing != 0)]", true, true],
  ["$[?(@.missing < 1)]", false, false],
  ["$[?(@.missing <= 0)]", false, false],
  ["$[?(@.missing >= 0)]", false, false],
  ["$[?(@.missing == @.other)]", true, true],
  ["$[?(@.z == 0)]", true, true],
  ["$[?(@.nz == 0)]", true, true],
  ["$[?(@.f < @.t)]", true, true],
  ["$[?(@.t > @.f)]", true, true],
  ["$[?(@.nul == 0)]", false, false],
  ["$[?(@.nul >= 0)]", true, true],
  ["$[?(@.es == 0)]", true, true],
  ["$[?(@.s0 == 0)]", true, true],
  ["$[?(@.one >= 1)]", true, true],
  ["$[?(@.arr == 0)]", false, true]
];

test("eval 'safe' and 'native' keep JavaScript comparison semantics", () => {
  for (const [query, safe, native] of javascriptSample) {
    assert.equal(matches(query, javascriptElement, { eval: "safe" }), safe, `eval 'safe': ${query}`);
    assert.equal(matches(query, javascriptElement, { eval: "native" }), native, `eval 'native': ${query}`);
  }
});
