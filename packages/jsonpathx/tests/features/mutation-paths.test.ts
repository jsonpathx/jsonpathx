import test from "node:test";
import assert from "node:assert/strict";
import { set, update, deleteAtPath, insert, push, unshift, increment, toggle, merge, JSONPath } from "../../src/index.js";
import {
  SENTINEL,
  generateCase,
  increment10,
  isPrefix,
  locate,
  objectsOf,
  refDelete,
  refInsert,
  refSet,
  refUpdate,
  wrap
} from "./mutation-model.js";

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


test("a selected node inside a selected array keeps its place for unshift and insert", async () => {
  const d = [0, 0, [0, [], {}]];
  assert.deepStrictEqual(JSONPath({ path: "$..[2]", json: d, resultType: "pointer" }), ["/2", "/2/2"]);
  assert.deepStrictEqual((await unshift(d, "$..[2]", "X")).data, [0, 0, ["X", 0, [], {}]]);
  assert.deepStrictEqual((await insert(d, "$..[2]", "X", { position: "start" })).data, [0, 0, ["X", 0, [], {}]]);
  const nestedArrays = [[["a"]], 1];
  assert.deepStrictEqual((await unshift(nestedArrays, "$..[0]", "X")).data, [["X", ["X", "a"]], 1]);
  assert.deepStrictEqual(d, [0, 0, [0, [], {}]]);
});

test("update-based mutations never write into the input in immutable mode", async () => {
  const e = { a: { b: 1 } };
  const r = await increment(e, "$..*", 10);
  assert.deepStrictEqual(e, { a: { b: 1 } });
  assert.deepStrictEqual(r.data, { a: { b: 11 } });
  assert.notStrictEqual((r.data as { a: unknown }).a, e.a);

  const t = { a: { b: true } };
  assert.deepStrictEqual((await toggle(t, "$..*")).data, { a: { b: false } });
  assert.deepStrictEqual(t, { a: { b: true } });

  const m = { a: { b: { c: 1 } } };
  assert.deepStrictEqual((await merge(m, "$..*", { z: 0 })).data, { a: { b: { c: { z: 0 }, z: 0 }, z: 0 } });
  assert.deepStrictEqual(m, { a: { b: { c: 1 } } });

  const same = { a: { b: 1 } };
  const kept = await update(same, "$..*", (v) => v);
  assert.deepStrictEqual(same, { a: { b: 1 } });
  assert.notStrictEqual((kept.data as { a: unknown }).a, same.a);

  const value = { x: 1 };
  const s = await set({ a: { b: 1 } }, "$..*", value);
  assert.deepStrictEqual(s.data, { a: { x: 1 } });
  assert.deepStrictEqual(value, { x: 1 });
});

const DOCUMENTS = 5000;

test(`property: mutations change exactly the selected nodes (${DOCUMENTS} generated documents)`, async () => {
  let selectedTotal = 0;
  let nonEmpty = 0;
  let nested = 0;
  for (let seed = 1; seed <= DOCUMENTS; seed += 1) {
    const { doc, path, selected, selectedPaths } = generateCase(seed);
    const context = `seed ${seed}: ${JSON.stringify(path)} on ${JSON.stringify(doc)}`;
    selectedTotal += selected.length;
    if (selected.length) nonEmpty += 1;
    if (selected.some((a) => selected.some((b) => isPrefix(a, b)))) nested += 1;
    const sorted = (paths: string[]) => [...paths].sort();

    // The evaluator agrees with the reference on what the query selects.
    const libraryPaths = JSONPath({ path, json: doc, resultType: "path" }) as string[];
    assert.deepStrictEqual(sorted(libraryPaths), sorted(selectedPaths), `selection, ${context}`);

    const snapshot = structuredClone(doc);
    const inputObjects = objectsOf(doc);
    const originals = selected.map((keys) => locate(doc, keys)!.parent[locate(doc, keys)!.key as never]);
    const arrayPaths = selectedPaths.filter((_, i) => Array.isArray(originals[i]));
    const unique = [...new Set(selectedPaths)];
    const checks: [string, Promise<{ data: unknown; paths: string[] }>, unknown, string[]][] = [
      ["set", set(doc, path, SENTINEL), refSet(doc, selected, SENTINEL), selectedPaths],
      ["delete", deleteAtPath(doc, path), refDelete(doc, selected), unique],
      ["update", update(doc, path, wrap), refUpdate(doc, selected, wrap), selectedPaths],
      ["increment", increment(doc, path, 10), refUpdate(doc, selected, increment10), selectedPaths],
      ["insert", insert(doc, path, SENTINEL), refInsert(doc, selected, SENTINEL, false), arrayPaths],
      ["unshift", unshift(doc, path, SENTINEL), refInsert(doc, selected, SENTINEL, true), arrayPaths]
    ];
    for (const [name, run, expected, expectedPaths] of checks) {
      const result = await run;
      assert.deepStrictEqual(result.data, expected, `${name} data, ${context}`);
      assert.deepStrictEqual(sorted(result.paths), sorted(expectedPaths), `${name} paths, ${context}`);
      // Default immutable mode: the input is unchanged and shares nothing with the result.
      assert.deepStrictEqual(doc, snapshot, `${name} changed the input, ${context}`);
      for (const object of objectsOf(result.data)) {
        assert.ok(!inputObjects.has(object), `${name} result shares an object with the input, ${context}`);
      }
    }
  }
  // Keep the generator honest: most cases must select something, some must be nested.
  assert.ok(nonEmpty > DOCUMENTS * 0.6, `only ${nonEmpty} non-empty selections`);
  assert.ok(nested > 50, `only ${nested} nested selections`);
  assert.ok(selectedTotal > DOCUMENTS, `only ${selectedTotal} selected nodes`);
  console.log(`# property: ${DOCUMENTS} documents, ${nonEmpty} with a selection, ${selectedTotal} selected nodes, ${nested} nested`);
});
