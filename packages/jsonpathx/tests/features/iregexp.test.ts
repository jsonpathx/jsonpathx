import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath, querySync } from "../../src/index.js";
import { isAcceptedIRegexp, translateIRegexp } from "../../src/filter/iregexp.js";

function rfcMatch(pattern: string, value: string, fn: "match" | "search" = "match") {
  const result = JSONPath({ path: `$[?${fn}(@.s, @.p)]`, json: [{ s: value, p: pattern }], filterMode: "rfc" });
  return (result as unknown[]).length === 1;
}

test("I-Regexp: ordinary patterns", () => {
  assert.equal(rfcMatch("a.c", "abc"), true);
  assert.equal(rfcMatch("a.c", "a\nc"), false);
  assert.equal(rfcMatch("[a-c]+x?", "abca"), true);
  assert.equal(rfcMatch("[^a-c]{2,3}", "xyz"), true);
  assert.equal(rfcMatch("[^a-c]{2,3}", "xyzw"), false);
  assert.equal(rfcMatch("\\p{Lu}\\p{Ll}*", "Hello"), true);
  assert.equal(rfcMatch("\\P{L}+", "123"), true);
  assert.equal(rfcMatch("a|ab", "ab"), true);
  assert.equal(rfcMatch("\\.\\*\\-\\[\\]\\{\\}\\(\\)\\|\\\\\\^$", ".*-[]{}()|\\^$"), true);
  assert.equal(rfcMatch("[\\-a]+", "-a-"), true);
  assert.equal(rfcMatch("x{3}", "xxx"), true);
  assert.equal(rfcMatch("x{2,}", "xxxxx"), true);
  assert.equal(rfcMatch("(ab)+", "abab"), true);
});

test("I-Regexp: ^ and $ are ordinary characters", () => {
  assert.equal(rfcMatch("^ab", "^ab"), true);
  assert.equal(rfcMatch("^ab", "ab"), false);
  assert.equal(rfcMatch("ab$", "ab$"), true);
  assert.equal(rfcMatch("b$", "ab$", "search"), true);
  assert.equal(rfcMatch("b$", "ab", "search"), false);
});

test("I-Regexp: syntax outside RFC 9485 yields false", () => {
  for (const pattern of ["(?=a)a", "(?!b)a", "(?<=a)b", "(a)\\1", "\\d", "\\w+", "\\s", "\\b", "(?:a)", "(?<n>a)", "a*?", "a+?", "a{1,2}?", "\\x41", "\\u0041", "[[:alpha:]]", "\\p{Letter}", "\\p{Script=Latin}", "a{2,1}", "[z-a]", "a{", "(a", "a)", "*a", "a**", "\\"]) {
    assert.equal(rfcMatch(pattern, "aaaa"), false, pattern);
    assert.equal(rfcMatch(pattern, "aaaa", "search"), false, pattern);
  }
});

test("I-Regexp: nested and overlapping repetition is matched, not refused", () => {
  const long = "a".repeat(30) + "!";
  for (const pattern of ["(a+)+b", "(a*)*b", "(a|a)+b", "(a|aa)+b", "(a?)+b", "a*a*a*b"]) {
    assert.equal(rfcMatch(pattern, long), false, pattern);
    assert.equal(rfcMatch(pattern, long, "search"), false, pattern);
    assert.equal(rfcMatch(pattern, "aaab"), true, pattern);
  }
  assert.equal(rfcMatch("(ab*)*", "abbab"), true);
  assert.equal(rfcMatch("(a{2})+", "aaaa"), true);
  assert.equal(rfcMatch("(a{2})+", "aaa"), false);
  assert.equal(rfcMatch("((a)+)?", ""), true);
  assert.equal(rfcMatch("x{0}", ""), true);
  assert.equal(rfcMatch("x{2,}y?", "xxxxy"), true);
});

test("I-Regexp: patterns that compile to more than the state limit are refused", () => {
  assert.equal(isAcceptedIRegexp("a{256}"), true);
  assert.equal(isAcceptedIRegexp("a{257}"), false);
  assert.equal(isAcceptedIRegexp("(a{100}){100}"), false);
  assert.equal(isAcceptedIRegexp("a{99999999999999999999}"), false);
  assert.equal(rfcMatch("a{257}", "a".repeat(257)), false);
  assert.equal(rfcMatch("a{256}", "a".repeat(256)), true);
});

test("I-Regexp: astral characters, lone surrogates and categories", () => {
  assert.equal(rfcMatch(".", "😀"), true);
  assert.equal(rfcMatch("..", "😀"), false);
  assert.equal(rfcMatch("[😀-😂]", "😁"), true);
  assert.equal(rfcMatch("\\p{So}", "😀"), true);
  assert.equal(rfcMatch("[^\\p{L}\\p{N}]+", "-+ "), true);
  assert.equal(rfcMatch("[^\\p{L}\\p{N}]+", "-a"), false);
  assert.equal(rfcMatch("\\p{Lu}\\P{Lu}", "Éé"), true);
  assert.equal(rfcMatch("a.b", "a\uD800b"), true);
});

test("I-Regexp: the matcher agrees with the ECMAScript translation", () => {
  let seed = 42;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)] as T;
  const atoms = ["a", "b", "c", ".", "[ab]", "[^a]", "[a-c]", "\\p{L}", "\\P{Ll}", "\\.", "é", "😀"];
  const gen = (depth: number): string => {
    const r = random();
    if (depth <= 0 || r < 0.3) return pick(atoms);
    if (r < 0.5) return gen(depth - 1) + gen(depth - 1);
    if (r < 0.65) return `(${gen(depth - 1)}|${gen(depth - 1)})`;
    if (r < 0.85) return `(${gen(depth - 1)})${pick(["*", "+", "?", "{2}", "{1,3}", "{0,}"])}`;
    return pick(atoms) + pick(["*", "+", "?", "{2,}"]);
  };
  const alphabet = ["a", "b", "c", "A", ".", "é", "😀", "\n", "1"];
  let checked = 0;
  for (let i = 0; i < 400; i += 1) {
    const pattern = gen(3);
    const source = translateIRegexp(pattern);
    assert.ok(source !== null, pattern);
    const full = new RegExp(`^(?:${source})$`, "u");
    const partial = new RegExp(source as string, "u");
    for (let j = 0; j < 5; j += 1) {
      let value = "";
      const length = Math.floor(random() * 6);
      for (let k = 0; k < length; k += 1) value += pick(alphabet);
      assert.equal(rfcMatch(pattern, value), full.test(value), `match ${pattern} ${JSON.stringify(value)}`);
      assert.equal(rfcMatch(pattern, value, "search"), partial.test(value), `search ${pattern} ${JSON.stringify(value)}`);
      checked += 1;
    }
  }
  assert.equal(checked, 2000);
});

test("I-Regexp: the tested string is capped at 65536 code units", () => {
  const ok = "a".repeat(65536);
  const tooLong = "a".repeat(65537);
  assert.equal(rfcMatch("a+", ok), true);
  assert.equal(rfcMatch("a+", tooLong), false);
  assert.equal(rfcMatch("a", tooLong, "search"), false);
});

test("I-Regexp: patterns from the document follow the same rules", () => {
  const json = [{ s: "aaaa", p: "(?=a)a+" }, { s: "aaaa", p: "a+" }];
  assert.deepStrictEqual(JSONPath({ path: "$[?match(@.s, @.p)].p", json, filterMode: "rfc" }), ["a+"]);
});

test("I-Regexp: patterns longer than 4096 code points are refused", () => {
  assert.equal(isAcceptedIRegexp("[" + "b".repeat(4094) + "]"), true);
  assert.equal(isAcceptedIRegexp("[" + "b".repeat(4095) + "]"), false);
  assert.equal(isAcceptedIRegexp("[" + "😀".repeat(4094) + "]"), true);
  assert.equal(isAcceptedIRegexp("[" + "😀".repeat(4095) + "]"), false);
  assert.equal(isAcceptedIRegexp("[" + "b".repeat(5000) + "]"), false);
});

test("I-Regexp: groups nested deeper than 64 are refused without throwing", () => {
  const nest = (depth: number, close: string) => "(".repeat(depth) + "a" + close.repeat(depth);
  assert.equal(isAcceptedIRegexp(nest(64, ")")), true);
  assert.equal(rfcMatch(nest(64, ")*"), "aa"), true);
  assert.equal(isAcceptedIRegexp(nest(65, ")")), false);
  assert.equal(rfcMatch(nest(2000, ")"), "a"), false);
  assert.equal(rfcMatch("(".repeat(3000), "a"), false);
});

test("I-Regexp: large classes and category sets", () => {
  const big = "[^" + "bcd".repeat(300) + "x-z\\p{Lu}\\P{L}\\p{Lu}\\p{N}]";
  assert.equal(rfcMatch(`${big}+`, "éaé"), true);
  assert.equal(rfcMatch(`${big}+`, "éAé"), false);
  assert.equal(rfcMatch(`${big}+`, "é1"), false);
  assert.equal(rfcMatch("[\\p{L}\\P{L}]+", "a1 😀"), true);
  assert.equal(rfcMatch("[\\p{Ll}\\p{Lu}]+", "aBé"), true);
  assert.equal(rfcMatch("[\\p{Ll}\\p{Lu}]+", "aBǅ"), false);
  assert.equal(rfcMatch("\\p{Lt}", "ǅ"), true);
  assert.equal(rfcMatch("\\p{Cn}", "\u0378"), true);
  assert.equal(rfcMatch("\\p{Co}", "\ue000"), true);
  assert.equal(rfcMatch("\\p{C}", "\ud800"), true);
});

test("I-Regexp: one string tested from many items gives the same results", () => {
  const s = "é".repeat(5000) + "x";
  const json = { s, items: Array.from({ length: 50 }, (_, i) => ({ p: i % 2 ? "\\p{L}+x" : "\\p{L}+y" })) };
  const result = JSONPath({ path: "$.items[?match($.s, @.p)].p", json, filterMode: "rfc" }) as string[];
  assert.equal(result.length, 25);
  assert.ok(result.every((p) => p === "\\p{L}+x"));
});

// Results are reused across queries, so each test uses patterns of its own (tag).
function budgetDoc(items: number, distinct: boolean, tag: string) {
  return {
    s: "a".repeat(2000),
    items: Array.from({ length: items }, (_, i) => ({ p: distinct ? `a{200}${tag}${i}` : `a{200}${tag}` }))
  };
}

test("regex budget: a query with many costly distinct patterns stops with a limit error", () => {
  const json = budgetDoc(10000, true, "b");
  for (const extra of [{}, { ignoreEvalErrors: true }]) {
    assert.throws(
      () => JSONPath({ path: "$.items[?search($.s, @.p)]", json, filterMode: "rfc", ...extra }),
      { name: "RegexLimitError", message: /maxRegexSteps/ }
    );
  }
  assert.throws(
    () => JSONPath({ path: "$.items[?(search(@root.s, @.p))]", json, eval: "safe", ignoreEvalErrors: true }),
    { name: "RegexLimitError" }
  );
});

test("regex budget: the option lowers, raises or disables it", () => {
  const path = "$.items[?search($.s, @.p)]";
  const run = (tag: string, extra: Record<string, unknown>) =>
    JSONPath({ path, json: budgetDoc(20, true, tag), filterMode: "rfc", ...extra }) as unknown[];
  assert.equal(run("c", {}).length, 0);
  assert.throws(() => run("d", { maxRegexSteps: 10000 }), { name: "RegexLimitError" });
  assert.equal(run("e", { maxRegexSteps: 10000000 }).length, 0);
  assert.equal(run("f", { maxRegexSteps: Infinity }).length, 0);
  assert.equal(run("g", { maxRegexSteps: 0 }).length, 0);
  assert.throws(
    () => querySync(path, budgetDoc(20, true, "h"), { filterMode: "rfc", enableCache: false, maxRegexSteps: 10000 }),
    { name: "RegexLimitError" }
  );
  assert.throws(() => run("i", { maxRegexSteps: -1 }), TypeError);
});

test("regex budget: a reused result costs nothing", () => {
  // One search of a 2000-character string with a{200}b costs about 400,000 steps.
  const path = "$.items[?search($.s, @.p)]";
  assert.equal((JSONPath({ path, json: budgetDoc(1000, false, "j"), filterMode: "rfc", maxRegexSteps: 600000 }) as unknown[]).length, 0);
  assert.throws(() => JSONPath({ path, json: budgetDoc(2, true, "k"), filterMode: "rfc", maxRegexSteps: 600000 }), { name: "RegexLimitError" });
});

test("regex budget: each query has its own budget", () => {
  for (let i = 0; i < 5; i += 1) {
    const json = budgetDoc(1, false, `m${i}`);
    assert.equal((JSONPath({ path: "$.items[?search($.s, @.p)]", json, filterMode: "rfc", maxRegexSteps: 600000 }) as unknown[]).length, 0);
  }
});
