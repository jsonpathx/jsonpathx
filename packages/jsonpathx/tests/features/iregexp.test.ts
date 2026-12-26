import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath } from "../../src/index.js";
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
  assert.equal(isAcceptedIRegexp("a{1000}"), true);
  assert.equal(isAcceptedIRegexp("a{1001}"), false);
  assert.equal(isAcceptedIRegexp("(a{100}){100}"), false);
  assert.equal(isAcceptedIRegexp("a{99999999999999999999}"), false);
  assert.equal(rfcMatch("a{1001}", "a".repeat(1001)), false);
  assert.equal(rfcMatch("a{1000}", "a".repeat(1000)), true);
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
