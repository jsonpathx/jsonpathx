import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath } from "../../src/index.js";

const books = {
  store: {
    book: [
      { category: "reference", author: "Nigel Rees", price: 8.95, tags: ["classic"] },
      { category: "fiction", author: "Evelyn Waugh", price: 12.99, tags: [] },
      { category: "fiction", author: "Herman Melville", price: 8.99, isbn: "0-553-21311-3", tags: ["sea", "classic"] }
    ]
  }
};

function safe(path: string, json: unknown = books, sandbox?: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return JSONPath({ path, json, eval: "safe", ...(sandbox ? { sandbox } : {}), ...extra });
}

const refused = { name: /^(ParseError|SafeEvalError)$/ };

test("safe: comparisons, logic and arithmetic", () => {
  assert.deepStrictEqual(safe("$..book[?(@.price < 10)].author"), ["Nigel Rees", "Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@.price < 10 && @.category === 'fiction')].author"), ["Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@.price > 12 || @.isbn)].author"), ["Evelyn Waugh", "Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(!(@.category == \"fiction\"))].author"), ["Nigel Rees"]);
  assert.deepStrictEqual(safe("$..book[?(@.price * (1 - 0.5) < 4.5)].author"), ["Nigel Rees", "Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@.price % 2 > 0.9 && @.price / 1 >= 8.99)].author"), ["Evelyn Waugh", "Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(-@.price < -12)].author"), ["Evelyn Waugh"]);
  assert.deepStrictEqual(safe("$..book[?(@.price != 8.95 && @.price !== 12.99)].author"), ["Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?((@.isbn ?? 'none') == 'none')].author"), ["Nigel Rees", "Evelyn Waugh"]);
  assert.deepStrictEqual(safe("$..book[?(@.isbn ? true : false)].author"), ["Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@.isbn === undefined && @.missing == null)].author"), ["Nigel Rees", "Evelyn Waugh"]);
  assert.deepStrictEqual(safe("$..book[?(@.price > 1e1 && 'a' + 'b' === 'ab')].author"), ["Evelyn Waugh"]);
});

test("safe: member access, brackets and length", () => {
  assert.deepStrictEqual(safe("$..book[?(@['author'] == 'Nigel Rees')].price"), [8.95]);
  assert.deepStrictEqual(safe("$..book[?(@.tags.length > 1)].author"), ["Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@.tags[0] == 'classic')].author"), ["Nigel Rees"]);
  assert.deepStrictEqual(safe("$..book[?(@.author.length == 10)].author"), ["Nigel Rees"]);
  assert.deepStrictEqual(safe("$..book[?(@.author[0] == 'E')].author"), ["Evelyn Waugh"]);
  assert.deepStrictEqual(safe("$..book[?(@[key] == 'reference')].author", books, { key: "category" }), ["Nigel Rees"]);
});

test("safe: context names", () => {
  assert.deepStrictEqual(safe("$..book[?(@property == 0)].author"), ["Nigel Rees"]);
  assert.deepStrictEqual(safe("$..book[?(@parentProperty == 2)].author"), ["Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@parent.length == 3 && @root.store.book[1].price == 12.99)].price"), [8.95, 12.99, 8.99]);
  assert.deepStrictEqual(safe("$..book[?(@path.length > 0)].price", books, undefined, { resultType: "value" }), [8.95, 12.99, 8.99]);
  assert.deepStrictEqual(safe("$.store.book[?(@ && @.price < 9)].price"), [8.95, 8.99]);
});

test("safe: string and array methods", () => {
  assert.deepStrictEqual(safe("$..book[?(@.author.startsWith('Ev'))].price"), [12.99]);
  assert.deepStrictEqual(safe("$..book[?(@.author.endsWith('ville'))].price"), [8.99]);
  assert.deepStrictEqual(safe("$..book[?(@.author.toLowerCase().includes('rees'))].price"), [8.95]);
  assert.deepStrictEqual(safe("$..book[?(@.author.toUpperCase().indexOf('WAUGH') > 0)].price"), [12.99]);
  assert.deepStrictEqual(safe("$..book[?(' x '.trim() == 'x' && @.tags.includes('sea'))].price"), [8.99]);
  assert.deepStrictEqual(safe("$..book[?(@.tags.indexOf('classic') == 1)].price"), [8.99]);
});

test("safe: sandbox values and functions", () => {
  const sandbox = { limit: 10, cfg: { min: 9 }, cheap: (book: { price: number }) => book.price < 9, between: (v: number, a: number, b: number) => v > a && v < b };
  assert.deepStrictEqual(safe("$..book[?(@.price < limit)].author", books, sandbox), ["Nigel Rees", "Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(@.price > cfg.min)].author", books, sandbox), ["Evelyn Waugh"]);
  assert.deepStrictEqual(safe("$..book[?(cheap(@))].author", books, sandbox), ["Nigel Rees", "Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[?(between(@.price, 8.96, 13))].author", books, sandbox), ["Evelyn Waugh", "Herman Melville"]);
});

test("safe: sandbox functions are called without a receiver", () => {
  let receiver: unknown = "unset";
  const sandbox = {
    probe(this: unknown) {
      receiver = this;
      return true;
    }
  };
  safe("$..book[?(probe())]", books, sandbox);
  assert.equal(receiver, undefined);
});

test("safe: RFC functions", () => {
  assert.deepStrictEqual(safe("$..book[?(length(@.author) > 11)].price"), [12.99, 8.99]);
  assert.deepStrictEqual(safe("$..book[?(count(@.isbn) == 1)].price"), [8.99]);
  assert.deepStrictEqual(safe("$..book[?(value(@.price) == 8.95)].price"), [8.95]);
  assert.deepStrictEqual(safe("$..book[?(match(@.author, 'N.*s'))].price"), [8.95]);
  assert.deepStrictEqual(safe("$..book[?(search(@.author, 'Mel'))].price"), [8.99]);
});

test("safe: script segments use the same grammar", () => {
  assert.deepStrictEqual(safe("$..book[(@.length-1)].author"), ["Herman Melville"]);
  assert.deepStrictEqual(safe("$..book[(@.length-1)].author", books, undefined, { filterMode: "rfc" }), ["Herman Melville"]);
});

test("safe: script segments require eval to be on, also in rfc mode", () => {
  assert.throws(() => JSONPath({ path: "$..book[(@.length-1)]", json: books, filterMode: "rfc" }), { message: /eval/i });
  assert.throws(() => JSONPath({ path: "$..book[(@.length-1)]", json: books }), { message: /eval/i });
});

test("safe: xpath filter mode uses the same grammar", () => {
  assert.deepStrictEqual(
    safe("$.store.book[?(@[0].price < 9)]", books, undefined, { filterMode: "xpath" }).length,
    1
  );
  assert.throws(() => safe("$.store.book[?(@.constructor)]", books, undefined, { filterMode: "xpath" }), refused);
});

test("safe: never compiles code with the Function constructor", () => {
  const original = globalThis.Function;
  const trap = new Proxy(original, {
    construct() {
      throw new Error("Function constructor used");
    },
    apply() {
      throw new Error("Function constructor used");
    }
  });
  (globalThis as { Function: unknown }).Function = trap;
  try {
    assert.deepStrictEqual(safe("$..book[?(@.price < limit && @.author.includes('e'))].price", books, { limit: 9 }), [8.95, 8.99]);
    assert.deepStrictEqual(safe("$..book[(@.length-2)].price"), [12.99]);
  } finally {
    (globalThis as { Function: unknown }).Function = original;
  }
});

test("safe: unknown identifiers are refused", () => {
  assert.throws(() => safe("$..book[?(@.price < limit + extra)]", books, { limit: 10 }), { message: /unsafe identifier/i });
  for (const name of ["globalThis", "process", "require", "Function", "eval", "this", "Symbol", "Array", "Object", "value", "root"]) {
    assert.throws(() => safe(`$..book[?(${name})]`), { message: /unsafe identifier/i }, name);
  }
});

test("safe: inherited names are not sandbox names", () => {
  for (const name of ["toString", "hasOwnProperty", "valueOf"]) {
    assert.throws(() => safe(`$..book[?(${name})]`, books, { limit: 1 }), { message: /unsafe identifier/i }, name);
  }
});

test("safe: member names constructor, __proto__ and prototype are refused at parse", () => {
  for (const name of ["constructor", "__proto__", "prototype"]) {
    assert.throws(() => safe(`$..book[?(@.${name})]`), refused, `.${name}`);
    assert.throws(() => safe(`$..book[?(@['${name}'])]`), refused, `['${name}']`);
    assert.throws(() => safe(`$..book[?(@.author.${name})]`), refused, `author.${name}`);
  }
});

test("safe: computed member names are checked at evaluation", () => {
  const doc = { items: [{ k: "constructor", p: "__proto__", q: "prototype" }] };
  for (const key of ["k", "p", "q"]) {
    assert.throws(() => safe(`$.items[?(@[@.${key}])]`, doc), refused, key);
  }
  assert.throws(() => safe("$.items[?(@['con' + 'structor'])]", doc), refused);
  assert.throws(() => safe("$.items[?(@[name])]", doc, { name: "__proto__" }), refused);
});

test("safe: a document's own forbidden keys are refused too", () => {
  const doc = { items: [JSON.parse('{"__proto__": {"x": 1}, "constructor": 2}')] };
  assert.throws(() => safe("$.items[?(@.constructor)]", doc), refused);
  assert.throws(() => safe("$.items[?(@[\"__proto__\"])]", doc), refused);
});

test("safe: only own data properties are read", () => {
  assert.deepStrictEqual(safe("$..book[?(@.toString)]"), []);
  assert.deepStrictEqual(safe("$..book[?(@.hasOwnProperty)]"), []);
  assert.deepStrictEqual(safe("$..book[?(@.author.charAt)]"), []);
});

test("safe: accessor properties are refused", () => {
  let calls = 0;
  const item = { a: 1 };
  Object.defineProperty(item, "g", {
    enumerable: true,
    get() {
      calls += 1;
      return true;
    }
  });
  assert.throws(() => safe("$.items[?(@.g)]", { items: [item] }), refused);
  assert.throws(() => safe("$.items[?(@['g'])]", { items: [item] }), refused);
  assert.equal(calls, 0);
});

test("safe: functions are not data", () => {
  const fnDoc = { items: [{ f: () => 1 }] };
  assert.throws(() => safe("$.items[?(@.f)]", fnDoc), refused);
  const sandbox = { isLow: () => true, pass: (x: unknown) => x, makeFn: () => () => 1, box: () => ({ fn: () => 1 }) };
  assert.throws(() => safe("$..book[?(isLow)]", books, sandbox), refused);
  assert.throws(() => safe("$..book[?(pass(isLow))]", books, sandbox), refused);
  assert.throws(() => safe("$..book[?(isLow.name)]", books, sandbox), refused);
  assert.throws(() => safe("$..book[?(makeFn())]", books, sandbox), refused);
  assert.throws(() => safe("$..book[?(box().fn)]", books, sandbox), refused);
});

test("safe: only the listed methods can be called", () => {
  for (const expr of [
    "@.author.charAt(0)",
    "@.author.at(0)",
    "@.tags.map(1)",
    "@.author.concat('x')",
    "@.author.split(' ')",
    "@.author.replace('a', 'b')",
    "@.hasOwnProperty('a')",
    "@.author['toUpperCase']()",
    "(@.author)()",
    "@.price.toFixed(2)"
  ]) {
    assert.throws(() => safe(`$..book[?(${expr})]`), refused, expr);
  }
});

test("safe: syntax outside the grammar is refused", () => {
  for (const expr of [
    "@.a = 1",
    "@.a += 1",
    "@.a++",
    "(@.a, @.b)",
    "x => 1",
    "function () { return 1 }",
    "new Date()",
    "`template`",
    "/re/.test(@.a)",
    "@.a /* c */ == 1",
    "@.a // c",
    "typeof @.a",
    "void 0",
    "delete @.a",
    "'a' in @",
    "@ instanceof Object",
    "[1, 2]",
    "({ a: 1 })",
    "@.a?.b",
    "@.\\u0061",
    "'\\a'",
    "0x10",
    "1n",
    "@.a ~ 1",
    "@.a & 1",
    "@.a | 1",
    "@.a << 1",
    "@.a ** 2",
    "@foo",
    "@number()",
    "#a",
    "@.a\u00a0== 1",
    "@.na\u00efve",
    "",
    "@.a ==",
    "(@.a",
    "@.a)"
  ]) {
    assert.throws(() => safe(`$..book[?(${expr})]`), refused, JSON.stringify(expr));
  }
});

test("safe: expression length and nesting are capped", () => {
  const long = "@.price < 10" + " && @.price < 10".repeat(300);
  assert.ok(long.length > 4096);
  assert.throws(() => safe(`$..book[?(${long})]`), refused);
  const deep = "(".repeat(70) + "@.price" + ")".repeat(70);
  assert.throws(() => safe(`$..book[?(${deep})]`), refused);
  const chain = "1" + " + 1".repeat(80) + " > 0";
  assert.throws(() => safe(`$..book[?(${chain})]`), refused);
  const ok = "(".repeat(20) + "@.price < 10" + ")".repeat(20);
  assert.deepStrictEqual(safe(`$..book[?(${ok})].price`), [8.95, 8.99]);
});

test("safe: objects are not converted to strings or numbers", () => {
  const doc = { items: [{ o: { a: 1 }, l: [1] }] };
  assert.deepStrictEqual(safe("$.items[?(@.o == '[object Object]')]", doc), []);
  assert.deepStrictEqual(safe("$.items[?(@.l == 1)]", doc), []);
  assert.deepStrictEqual(safe("$.items[?(@.o < 1 || @.o >= 1)]", doc), []);
  assert.deepStrictEqual(safe("$.items[?((@.o + 1) === (@.o + 1))]", doc), []);
  assert.deepStrictEqual(safe("$.items[?(@.o === @.o && @.o == @.o)]", doc).length, 1);
});

test("safe: ignoreEvalErrors treats refusals as false", () => {
  assert.deepStrictEqual(safe("$..book[?(@.missing.deeper)]", books, undefined, { ignoreEvalErrors: true }), []);
  assert.throws(() => safe("$..book[?(@.missing.deeper)]"), refused);
});

test("native mode is unchanged", () => {
  const result = JSONPath({ path: "$..book[?(@.author.split(' ').length == 2 && @.price.toFixed(0) == '9')].author", json: books, eval: "native" });
  assert.deepStrictEqual(result, ["Nigel Rees", "Herman Melville"]);
});
