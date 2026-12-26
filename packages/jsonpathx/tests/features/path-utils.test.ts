import test from "node:test";
import assert from "node:assert/strict";
import { toPathArray, toPathString, toPointer, fromPointer, fromPointerArray } from "../../src/index.js";

test("path utils round trip", () => {
  const path = "$.store.book[0].title";
  const array = toPathArray(path);
  const str = toPathString(array);
  const pointer = toPointer(array);
  assert.strictEqual(str, "$.store.book[0].title");
  assert.strictEqual(pointer, "/store/book/0/title");
  assert.strictEqual(fromPointer(pointer), "$.store.book[0].title");
  assert.deepStrictEqual(fromPointerArray(pointer), ["$", "store", "book", 0, "title"]);
});

import { buildPath, JSONPath, normalize } from "../../src/index.js";

test("pointer conversion escapes quotes and keeps keys as keys", () => {
  assert.strictEqual(fromPointer("/x']..*['y"), "$['x\\']..*[\\'y']");
  assert.deepStrictEqual(JSONPath({ path: fromPointer("/x']..*['y"), json: { x: { a: { y: "secret" } } } }), []);
  assert.deepStrictEqual(JSONPath({ path: fromPointer("/x']..*['y"), json: { "x']..*['y": 1 } }), [1]);
  assert.strictEqual(fromPointer("/a'b"), "$['a\\'b']");
  assert.strictEqual(fromPointer("/a\\b"), "$['a\\\\b']");
  assert.strictEqual(fromPointer("/01"), "$['01']");
  assert.strictEqual(fromPointer("/"), "$['']");
  assert.strictEqual(fromPointer("/ "), "$[' ']");
  assert.strictEqual(fromPointer("/-1"), "$['-1']");
  assert.strictEqual(fromPointer("/1e3"), "$['1e3']");
  assert.strictEqual(fromPointer("/a~1b~0c"), "$['a/b~c']");
  assert.strictEqual(fromPointer("/0"), "$[0]");
  assert.strictEqual(fromPointer("/10"), "$[10]");
  assert.deepStrictEqual(fromPointerArray("/01/"), ["$", "01", ""]);
  assert.deepStrictEqual(fromPointerArray("/99999999999999999999"), ["$", "99999999999999999999"]);
});

test("path strings escape every key the same way as normalized paths", () => {
  assert.strictEqual(toPathString(["$", "a'b"]), "$['a\\'b']");
  assert.strictEqual(toPathString(["$", "x\ny", "\u0001"]), "$['x\\ny']['\\u0001']");
  assert.strictEqual(toPathString(["$", "", 0]), "$[''][0]");
  assert.strictEqual(toPathString(["$", "a b", "c"]), "$['a b'].c");
  assert.strictEqual(buildPath(["a'b"]), "$['a\\'b']");
  assert.strictEqual(buildPath(["a", "b\\c", 1]), "$.a['b\\\\c'][1]");
  assert.deepStrictEqual(JSONPath({ path: buildPath(["a'b"]), json: { "a'b": 1 } }), [1]);
  assert.strictEqual(normalize(buildPath(["x\ny"])), "$['x\\ny']");
});

test("toPathArray reads quoted keys as strings", () => {
  assert.deepStrictEqual(toPathArray("$['1abc']"), ["$", "1abc"]);
  assert.deepStrictEqual(toPathArray("$['01'][2]"), ["$", "01", 2]);
  assert.deepStrictEqual(toPathArray("$['a\\'b']['c]d']"), ["$", "a'b", "c]d"]);
  assert.deepStrictEqual(toPathArray('$["x\\ny"]'), ["$", "x\ny"]);
});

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

const POINTERS = 5000;
const tokenPieces = [
  "~0", "~1", "~0~1", "~1~0", "a", "b", "'", '"', "\\", "]", "[", "..", ".", "$", "*", "@", "?", " ", "\n", "\u0001",
  "é", "😀", "0", "1", "01", "10", "-", "-1", "1e3", "99999999999999999999", "x']..*['y", ""
];

function randomPointer(rand: () => number): string {
  const tokens: string[] = [];
  const count = 1 + Math.floor(rand() * 5);
  for (let i = 0; i < count; i += 1) {
    let token = "";
    const pieces = Math.floor(rand() * 4);
    for (let j = 0; j < pieces; j += 1) {
      token += tokenPieces[Math.floor(rand() * tokenPieces.length)];
    }
    tokens.push(token);
  }
  return `/${tokens.join("/")}`;
}

test(`property: JSON Pointer round trip (${POINTERS} generated pointers)`, () => {
  const rand = mulberry32(20261226);
  let escapes = 0;
  for (let i = 0; i < POINTERS; i += 1) {
    const pointer = randomPointer(rand);
    if (/~[01]/.test(pointer)) escapes += 1;
    const keys = fromPointerArray(pointer);
    assert.strictEqual(toPointer(keys), pointer, `array round trip of ${JSON.stringify(pointer)}`);
    const path = fromPointer(pointer);
    assert.strictEqual(toPointer(path), pointer, `string round trip of ${JSON.stringify(pointer)} via ${JSON.stringify(path)}`);
    assert.deepStrictEqual(fromPointerArray(toPointer(keys)), keys, `reverse of ${JSON.stringify(pointer)}`);
    assert.deepStrictEqual(toPathArray(path), keys, `toPathArray of ${JSON.stringify(path)}`);
    // The path selects the node the pointer names, and nothing else.
    let doc: unknown = "target";
    for (let k = keys.length - 1; k >= 1; k -= 1) {
      const key = keys[k] as string | number;
      if (typeof key === "number") {
        const array: unknown[] = new Array(key + 1).fill(0);
        array[key] = doc;
        doc = array;
      } else {
        doc = { [key]: doc, decoy: { [key]: "decoy" } };
      }
    }
    if (keys.every((key) => typeof key === "string" || key < 1000)) {
      assert.deepStrictEqual(JSONPath({ path, json: doc }), ["target"], `query of ${JSON.stringify(path)}`);
    }
  }
  assert.ok(escapes > POINTERS / 4, `only ${escapes} pointers with ~0/~1 escapes`);
  console.log(`# pointer round trip: ${POINTERS} pointers, ${escapes} with ~0/~1 escapes`);
});
