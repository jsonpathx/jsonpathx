import test from "node:test";
import assert from "node:assert/strict";
import { JSONPath } from "../../src/index.js";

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

test("I-Regexp: a quantified group that contains a quantifier is refused", () => {
  for (const pattern of ["(a+)+b", "(a*)*b", "(a?)+", "(ab*)*", "((a)+)?", "(a{2})+"]) {
    assert.equal(rfcMatch(pattern, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!"), false, pattern);
    assert.equal(rfcMatch(pattern, "ab"), false, pattern);
  }
  assert.equal(rfcMatch("(ab)+c*", "ababcc"), true);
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
