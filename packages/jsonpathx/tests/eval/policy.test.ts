import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath } from "../../src/index.js";

const fixture = {
  store: {
    book: [
      { category: "reference", author: "Nigel", price: 8.95 },
      { category: "fiction", author: "Evelyn", price: 12.99 }
    ]
  }
};

test("eval disabled by default", () => {
  // JavaScript-style filters need eval; standard RFC 9535 filters run without it.
  assert.throws(() => JSONPath({ path: "$..book[?(@.price < 10 && @path)]", json: fixture }), {
    message: /eval/i
  });
  assert.deepStrictEqual(JSONPath({ path: "$..book[?(@.price < 10)].author", json: fixture }), ["Nigel"]);
});

test("preventEval overrides", () => {
  assert.throws(
    () => JSONPath({ path: "$..book[?(@.price < 10)]", json: fixture, eval: "native", preventEval: true }),
    { message: /preventEval/i }
  );
});

test("safe eval allows sandbox variables", () => {
  const result = JSONPath({
    path: "$..book[?(@.price < limit)].author",
    json: fixture,
    eval: "safe",
    sandbox: { limit: 10 }
  });
  assert.deepStrictEqual(result, ["Nigel"]);
});

test("safe eval rejects unknown identifiers", () => {
  assert.throws(
    () =>
      JSONPath({
        path: "$..book[?(@.price < limit + extra)].author",
        json: fixture,
        eval: "safe",
        sandbox: { limit: 10 }
      }),
    { message: /unsafe identifier/i }
  );
});

test("ignoreEvalErrors treats failures as false", () => {
  const result = JSONPath({
    path: "$..book[?(@.price < missingVar)].author",
    json: fixture,
    eval: "native",
    ignoreEvalErrors: true
  });
  assert.deepStrictEqual(result, []);
});
