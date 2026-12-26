import test from "node:test";
import assert from "node:assert/strict";
import { set, update, deleteAtPath, insert, merge, increment } from "../../src/index.js";

function prototypeSnapshot() {
  return {
    object: Reflect.ownKeys(Object.prototype).map(String).sort(),
    array: Reflect.ownKeys(Array.prototype).map(String).sort(),
    fn: Reflect.ownKeys(Function.prototype).map(String).sort(),
    toString: Reflect.ownKeys(Object.prototype.toString).map(String).sort()
  };
}

const forbiddenPaths = [
  "$.__proto__.polluted",
  "$['__proto__']['polluted']",
  '$["__proto__"].polluted',
  "$.constructor.prototype.polluted",
  "$['constructor']['prototype']['polluted']",
  "$.a.__proto__.polluted",
  "$.a.constructor",
  "$.__proto__",
  "$.list[0].__proto__.polluted",
  "$.prototype.polluted"
];

test("set with createPath refuses prototype keys", async () => {
  const before = prototypeSnapshot();
  for (const path of forbiddenPaths) {
    await assert.rejects(set({ a: {}, list: [{}] }, path, "yes", { createPath: true }), /prototype key/i, path);
    await assert.rejects(set({ a: {}, list: [{}] }, path, "yes", { createPath: true, immutable: false }), /prototype key/i, path);
  }
  assert.deepStrictEqual(prototypeSnapshot(), before);
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("update with createPath refuses prototype keys", async () => {
  const before = prototypeSnapshot();
  for (const path of forbiddenPaths) {
    await assert.rejects(update({ a: {} }, path, () => "yes", { createPath: true }), /prototype key/i, path);
  }
  assert.deepStrictEqual(prototypeSnapshot(), before);
});

test("mutations refuse a document's own prototype keys", async () => {
  const doc = () => JSON.parse('{"__proto__": {"isAdmin": true}, "constructor": {"x": 1}, "name": "n"}');
  const before = prototypeSnapshot();
  await assert.rejects(set(doc(), "$.__proto__.isAdmin", false), /prototype key/i);
  await assert.rejects(set(doc(), "$.constructor.x", 2), /prototype key/i);
  await assert.rejects(update(doc(), "$.constructor.x", () => 2), /prototype key/i);
  await assert.rejects(deleteAtPath(doc(), "$.__proto__"), /prototype key/i);
  await assert.rejects(merge(doc(), "$.constructor", { y: 1 }), /prototype key/i);
  await assert.rejects(increment(doc(), "$.constructor.x"), /prototype key/i);
  await assert.rejects(insert(doc(), "$.constructor", 1), /prototype key/i);
  assert.deepStrictEqual(prototypeSnapshot(), before);
});

test("createPath does not walk into inherited members", async () => {
  const before = prototypeSnapshot();
  const result = await set({}, "$.toString.x", 1, { createPath: true });
  assert.deepStrictEqual(prototypeSnapshot(), before);
  assert.deepStrictEqual(result.data, { toString: { x: 1 } });
  assert.equal(Object.getPrototypeOf(result.data), Object.prototype);
});

test("createPath builds plain containers with own properties", async () => {
  const result = await set({}, "$.a.b[0].c", 1, { createPath: true });
  assert.deepStrictEqual(result.data, { a: { b: [{ c: 1 }] } });
});

test("immutable clone keeps a __proto__ key as data", async () => {
  const doc = JSON.parse('{"__proto__": {"isAdmin": true}, "name": "n"}');
  const result = await set(doc, "$.name", "m");
  const data = result.data as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(data), Object.prototype);
  assert.equal(data.isAdmin, undefined);
  assert.ok(Object.prototype.hasOwnProperty.call(data, "__proto__"));
  assert.deepStrictEqual(Object.getOwnPropertyDescriptor(data, "__proto__")?.value, { isAdmin: true });
  assert.equal(data.name, "m");
});

test("ordinary keys still work", async () => {
  const result = await set({ a: { b: 1 } }, "$.a.b", 2);
  assert.deepStrictEqual(result.data, { a: { b: 2 } });
  const proto = await set({ a: {} }, "$.a.proto", 1, { createPath: true });
  assert.deepStrictEqual(proto.data, { a: { proto: 1 } });
});

test("prototype keys are refused before the query runs, also when escaped", async () => {
  await assert.rejects(set({}, "$['__pro\\u0074o__'].x", 1), /prototype key/i);
  await assert.rejects(set({}, "$..constructor", 1), /prototype key/i);
  await assert.rejects(deleteAtPath({}, "$['a','prototype']"), /prototype key/i);
});

test("a wildcard that reaches a document's own __proto__ key is refused", async () => {
  const doc = JSON.parse('{"__proto__": {"a": 1}, "b": {"a": 1}}');
  await assert.rejects(set(doc, "$.*.a", 2), /prototype key/i);
  assert.equal(({} as Record<string, unknown>).a, undefined);
});
