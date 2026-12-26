import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JSONPath } from "../../src/index.js";

// A strict Content Security Policy (no 'unsafe-eval') forbids new Function and eval.
// Only eval: 'native' may generate code; the default and eval: 'safe' never do.

type Counter = { calls: number };

function withCodeGenerationWatched<T>(run: () => T): { result: T; calls: number } {
  const counter: Counter = { calls: 0 };
  const originalFunction = globalThis.Function;
  const originalEval = globalThis.eval;
  const watchedFunction = new Proxy(originalFunction, {
    apply(target, thisArg, args) {
      counter.calls += 1;
      return Reflect.apply(target, thisArg, args);
    },
    construct(target, args, newTarget) {
      counter.calls += 1;
      return Reflect.construct(target, args, newTarget === watchedFunction ? target : newTarget);
    }
  });
  const watchedEval = (source: string) => {
    counter.calls += 1;
    return originalEval(source);
  };
  globalThis.Function = watchedFunction;
  globalThis.eval = watchedEval as typeof eval;
  try {
    return { result: run(), calls: counter.calls };
  } finally {
    globalThis.Function = originalFunction;
    globalThis.eval = originalEval;
  }
}

const books = {
  store: {
    book: [
      { category: "reference", author: "Nigel", price: 8.95 },
      { category: "fiction", author: "Evelyn", price: 12.99 }
    ]
  }
};

const extraQueries = [
  "$..book[?(@.price < 10)]",
  "$..book[?(@.price < limit)]",
  "$..book[?(@path.length > 0)]",
  "$..book[?(@parentProperty == 1)]",
  "$..book[?(@.author.startsWith('N'))]",
  "$..book[?(@.price === 8.95)]",
  "$..book[(@.length-1)]",
  "$..book[?(@.price > 10)]^"
];

async function filterCases(): Promise<Array<{ selector: string; document: unknown }>> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const cts = JSON.parse(await readFile(path.resolve(__dirname, "../../../../bench/cts.json"), "utf8")) as {
    tests: Array<{ selector: string; document?: unknown }>;
  };
  return [
    ...cts.tests
      .filter((entry) => entry.selector.includes("?") || entry.selector.includes("("))
      .map((entry) => ({ selector: entry.selector, document: entry.document ?? {} })),
    ...extraQueries.map((selector) => ({ selector, document: books }))
  ];
}

function runAll(cases: Array<{ selector: string; document: unknown }>, options: Record<string, unknown>): number {
  let ran = 0;
  for (const entry of cases) {
    for (const resultType of ["value", "path"]) {
      try {
        JSONPath({ ...options, path: entry.selector, json: entry.document, resultType, sandbox: { limit: 10 } });
      } catch {
        // Refusals are expected for some queries; only code generation matters here.
      }
      ran += 1;
    }
  }
  return ran;
}

test("no code generation with default options or eval: 'safe'", async () => {
  const cases = await filterCases();
  assert.ok(cases.length > 300, `only ${cases.length} cases`);
  for (const options of [{}, { eval: false }, { eval: "safe" }, { ignoreEvalErrors: true }, { eval: "safe", ignoreEvalErrors: true }]) {
    const { result: ran, calls } = withCodeGenerationWatched(() => runAll(cases, options));
    assert.ok(ran > 0);
    assert.equal(calls, 0, `${JSON.stringify(options)}: ${calls} calls of new Function or eval`);
  }
});

test("eval: 'native' does generate code (the watch works)", () => {
  // A query not seen before, so no cached function is reused.
  const unique = `$..book[?(@.price < ${Date.now() % 1000} + 0.5)]`;
  const { calls } = withCodeGenerationWatched(() => JSONPath({ path: unique, json: books, eval: "native" }));
  assert.ok(calls > 0);
});
