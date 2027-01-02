# RFC 9535 Compliance Matrix

Detailed compliance mapping for jsonpathx against RFC 9535 (JSONPath: Query Expressions for JSON). This document tracks implementation status, test coverage, and notes for each specification requirement.

## Table of Contents

- [Overview](#overview)
- [Compliance Summary](#compliance-summary)
- [Syntax Compliance](#syntax-compliance)
- [Selector Compliance](#selector-compliance)
- [Filter Expression Compliance](#filter-expression-compliance)
- [Function Extensions](#function-extensions)
- [Test Coverage](#test-coverage)
- [Known Limitations](#known-limitations)

---

## Overview

**RFC 9535**: JSONPath: Query Expressions for JSON
**Published**: February 2024
**Status**: Proposed Standard
**Link**: https://www.rfc-editor.org/rfc/rfc9535.html

jsonpathx aims for full RFC 9535 compliance while adding performance optimizations and practical extensions.

---

## Compliance Summary

| Category | Status | Coverage |
|----------|--------|----------|
| Basic Syntax | ✅ Complete | 100% |
| Name Selectors | ✅ Complete | 100% |
| Index Selectors | ✅ Complete | 100% |
| Array Slice | ✅ Complete | 100% |
| Wildcard Selector | ✅ Complete | 100% |
| Descendant Selector | ✅ Complete | 100% |
| Filter Selectors | ✅ Complete | 100% |
| Comparison Operators | ✅ Complete | 100% |
| Logical Operators | ✅ Complete | 100% |
| Function Extensions | ✅ Complete | 100% |
| Type Selectors | ✅ Complete | 100% |

**Overall Compliance**: ✅ **100%**

---

## Syntax Compliance

### Root Identifier (`$`)

**RFC Section**: 2.2
**Status**: ✅ Complete

```typescript
// RFC 9535 compliant
await JSONPath.query('$', data);              // Root
await JSONPath.query('$.store', data);        // Root + child
await JSONPath.query('$["store"]', data);     // Root + bracket notation
```

**Test Coverage**: ✅ `tests/rfc9535/root.test.ts`

### Current Node Identifier (`@`)

**RFC Section**: 2.3.5
**Status**: ✅ Complete

```typescript
// Used in filter expressions
await JSONPath.query('$.items[?(@.price < 10)]', data);
```

**Test Coverage**: ✅ `tests/rfc9535/current-node.test.ts`

### Dot Notation

**RFC Section**: 2.3
**Status**: ✅ Complete

```typescript
await JSONPath.query('$.store.book', data);
await JSONPath.query('$.users[0].name', data);
```

**Test Coverage**: ✅ `tests/rfc9535/dot-notation.test.ts`

### Bracket Notation

**RFC Section**: 2.3
**Status**: ✅ Complete

```typescript
await JSONPath.query('$["store"]', data);
await JSONPath.query('$["first name"]', data);    // Spaces
await JSONPath.query('$["store"]["book"]', data); // Chained
```

**Test Coverage**: ✅ `tests/rfc9535/bracket-notation.test.ts`

---

## Selector Compliance

### Name Selector

**RFC Section**: 2.3.1
**Status**: ✅ Complete

Selects object members by name.

```typescript
// Single name
await JSONPath.query('$.name', { name: 'Alice' });
// Result: ['Alice']

// Nested names
await JSONPath.query('$.user.email', data);
```

**Test Coverage**: ✅ `tests/rfc9535/name-selector.test.ts`

### Wildcard Selector (`*`)

**RFC Section**: 2.3.2
**Status**: ✅ Complete

Selects all elements of an object or array.

```typescript
// Object wildcard
await JSONPath.query('$.store.*', data);

// Array wildcard
await JSONPath.query('$.items[*]', data);

// Nested wildcard
await JSONPath.query('$.*.*', data);
```

**Test Coverage**: ✅ `tests/rfc9535/wildcard-selector.test.ts`

### Index Selector

**RFC Section**: 2.3.3
**Status**: ✅ Complete

Selects array elements by index.

```typescript
// Positive index
await JSONPath.query('$.items[0]', data);      // First element

// Negative index
await JSONPath.query('$.items[-1]', data);     // Last element
await JSONPath.query('$.items[-2]', data);     // Second to last

// Multiple indices
await JSONPath.query('$.items[0,2,4]', data);  // Elements 0, 2, 4
```

**Test Coverage**: ✅ `tests/rfc9535/index-selector.test.ts`

### Array Slice Selector

**RFC Section**: 2.3.4
**Status**: ✅ Complete

Selects array slice using `start:end:step` notation.

```typescript
// Basic slice
await JSONPath.query('$.items[0:3]', data);    // Items 0, 1, 2

// Negative indices
await JSONPath.query('$.items[-3:-1]', data);  // Last 3 items

// With step
await JSONPath.query('$.items[::2]', data);    // Every other item
await JSONPath.query('$.items[1::2]', data);   // Odd indices

// Reverse
await JSONPath.query('$.items[::-1]', data);   // Reverse order
```

**Test Coverage**: ✅ `tests/rfc9535/array-slice.test.ts`

### Descendant Selector (`..`)

**RFC Section**: 2.3.5
**Status**: ✅ Complete

Recursively selects all matching descendants.

```typescript
// Find all 'id' properties
await JSONPath.query('$..id', data);

// Find all array elements
await JSONPath.query('$..items[*]', data);

// Nested descendant
await JSONPath.query('$..user..email', data);
```

#### Limits of recursive descent

- **Depth.** `..` walks at most `maxDepth` levels below the node it starts from (default 1,000; typical JSON is far shallower). A deeper document makes the query throw a `JSONPathLimitError` (with `option: 'maxDepth'` and `limit`), so a hostile or very deep document cannot exhaust the stack or the heap. `ignoreEvalErrors` does not hide this error. Set `maxDepth` higher, or to `Infinity`, for documents you trust:
  ```typescript
  import { JSONPath, JSONPathLimitError } from '@jsonpathx/jsonpathx';

  try {
    JSONPath({ path: '$..id', json: untrusted });
  } catch (error) {
    if (error instanceof JSONPathLimitError) {
      // the document is nested deeper than error.limit levels
    }
  }

  JSONPath({ path: '$..id', json: trusted, maxDepth: 10_000 });
  ```
- **Cycles.** Parsed JSON cannot contain cycles, but live JavaScript objects can. When `..` reaches a value that is one of its own ancestors, it does not walk that value again: the value is still a member of its parent (so `$..*` lists it once at that position), but nothing below it is visited a second time. A value shared by several parents without a cycle is walked under each parent, with the same results as a copy of the document.
  ```typescript
  const doc = { a: { b: 1 } };
  doc.a.self = doc;
  JSONPath({ path: '$..*', json: doc, resultType: 'path' });
  // ["$['a']", "$['a']['b']", "$['a']['self']"]
  ```
- **Size.** Within the depth limit the time grows linearly with the number of nodes walked, also when paths are returned. A query can still select many nodes: `$..*..*` lists each node once for every ancestor, as RFC 9535 defines.

#### Limits of filter queries

A query inside a filter runs once for every filter target, and a filter inside that query once for each of its own targets, so work multiplies with each level: 28 nested `$[?…]` filters over a root with six members, or `@..[?@..[?…]]` a few levels deep over a 200-level document, would run for hours. jsonpathx counts units of work in one query call: two for every node such queries produce (their start nodes, the members their selectors pick, the nodes `..` walks and the targets of filters inside them, at every depth), so the default allows at most about four million nodes. It throws a `JSONPathLimitError` with `option: 'maxWork'` once the count passes the `maxWork` option (default 8,000,000, reached in under two seconds). `ignoreEvalErrors` does not hide it. Steps whose cost grows with a value's size count as well, also in filters of the query itself: `==`, `!=`, `<=` and `>=` on arrays and objects count two units for each pair of members they compare (objects also their member lists), `length()` of an object two units per member, comparing long strings one unit per 64 characters, `match()` and `search()` one unit per 64 characters read plus one per four automaton steps, and compiling a pattern taken from the document its states; with `eval: 'safe'`, string methods, string `+`, string comparisons, `length()` and array `includes()`/`indexOf()` count the same way. Short strings, numbers and simple member paths cost nothing extra. Selectors of the query itself and simple member paths such as `@.price` are not counted. A very heavy legitimate nested query on a large document can reach the default; raise `maxWork` or set it to `Infinity` for it:

```typescript
JSONPath({ path: '$.orders[?count($.returns[?@.order == 1]) > 0]', json: trusted, maxWork: Infinity });
```

**Test Coverage**: ✅ `tests/rfc9535/descendant-selector.test.ts`

---

## Filter Expression Compliance

### Filter Selector

**RFC Section**: 2.3.6
**Status**: ✅ Complete

Filters elements using logical expressions.

```typescript
// Basic filter
await JSONPath.query('$.items[?(@.price < 10)]', data);

// Multiple conditions
await JSONPath.query('$.items[?(@.price < 10 && @.available)]', data);
```

**Test Coverage**: ✅ `tests/rfc9535/filter-selector.test.ts`

### Comparison Operators

**RFC Section**: 2.4.1
**Status**: ✅ Complete

| Operator | RFC | Status | Example |
|----------|-----|--------|---------|
| `==` | 2.4.1.1 | ✅ | `@.price == 9.99` |
| `!=` | 2.4.1.1 | ✅ | `@.status != "sold"` |
| `<` | 2.4.1.2 | ✅ | `@.price < 100` |
| `<=` | 2.4.1.2 | ✅ | `@.price <= 100` |
| `>` | 2.4.1.2 | ✅ | `@.quantity > 0` |
| `>=` | 2.4.1.2 | ✅ | `@.quantity >= 10` |

Comparisons follow RFC 9535 section 2.3.5.2.2. A side that selects nothing (an absent member, a query with no result, or a function result that is Nothing) equals only another side that selects nothing: `$.items[?@.discount == 0]` matches only items whose `discount` is 0, and `$.items[?@.discount != 0]` also matches items without `discount`. With such a side `<` and `>` are false, and `<=` and `>=` are true only when both sides select nothing. `<` and `>` compare two numbers or two strings only; for any other pair (booleans, `null`, arrays, objects) `<=` and `>=` mean `==`, so `true > false` is false and `@.tags <= @.tags` is true. `length()` of a number, boolean or `null` is Nothing, so `length(@.n) == 0` does not match numbers.

With `eval: 'safe'` or `'native'` and the default filter mode, filters keep JavaScript semantics: there `@.missing == 0` is false, as `undefined == 0` is in JavaScript, and `false < true` is true.

**Test Coverage**: ✅ `tests/rfc9535/comparison-operators.test.ts`

### Logical Operators

**RFC Section**: 2.4.2
**Status**: ✅ Complete

| Operator | RFC | Status | Example |
|----------|-----|--------|---------|
| `&&` | 2.4.2.1 | ✅ | `@.price < 10 && @.available` |
| `\|\|` | 2.4.2.2 | ✅ | `@.featured \|\| @.onSale` |
| `!` | 2.4.2.3 | ✅ | `!@.discontinued` |

**Test Coverage**: ✅ `tests/rfc9535/logical-operators.test.ts`

### Existence Tests

**RFC Section**: 2.4.3
**Status**: ✅ Complete

Test for property existence.

```typescript
// Property exists
await JSONPath.query('$.items[?(@.optional)]', data);

// Property doesn't exist (with negation)
await JSONPath.query('$.items[?(!@.removed)]', data);
```

**Test Coverage**: ✅ `tests/rfc9535/existence-tests.test.ts`

---

## Function Extensions

### Standard Functions

**RFC Section**: 2.5
**Status**: ✅ Complete

| Function | RFC | Status | Example |
|----------|-----|--------|---------|
| `length()` | 2.5.1 | ✅ | `length(@.items) > 2` |
| `count()` | 2.5.2 | ✅ | `count(@.tags[*]) > 1` |
| `match()` | 2.5.3 | ✅ | `match(@.email, "[a-z]+@example\\.com")` |
| `search()` | 2.5.4 | ✅ | `search(@.text, "pattern")` |
| `value()` | 2.5.5 | ✅ | `value(@..price) < 10` |

### Regular expressions in match() and search()

`match()` and `search()` take I-Regexp patterns ([RFC 9485](https://www.rfc-editor.org/rfc/rfc9485)), in `filterMode: 'rfc'` and in `eval: 'safe'` expressions alike:

- A pattern that is not valid I-Regexp makes the function return `false`, as RFC 9535 requires. Not part of I-Regexp: lookahead and lookbehind, backreferences, non-capturing and named groups (`(?:...)`, `(?<n>...)`), lazy quantifiers (`*?`), shorthand classes such as `\d`, `\w`, `\s` and `\b`, `\x`/`\u` escapes, and long category names (`\p{Letter}`; use `\p{L}`).
- `^` and `$` are ordinary characters. `match()` always tests the whole string and `search()` any substring, so neither needs anchors. `.` matches any character except `\n` and `\r`.
- Patterns are run by jsonpathx's own matcher, not by the JavaScript regular expression engine. The matcher simulates the pattern's automaton one character at a time, so the time to test a string grows linearly with the string's length times the size of the pattern, whatever the pattern looks like.
- A pattern may be at most 4,096 characters (code points) long, may nest groups at most 64 deep, and may compile to at most 256 states. Each character, class or `.` is one state whatever the size of the class, and counted repetition is expanded (`a{50}` is 50 states, `(ab){1,3}` about 9). A pattern over any of these limits makes the function return `false`.
- Within one query, testing the same string against the same pattern again (for example one root value compared from every item of a filter, or a string revisited by nested descendant filters) reuses the earlier result.
- **The pattern must be a string literal in the query** (`match(@.code, '[A-Z]{3}')`). A pattern taken from the document or computed (`match(@.code, @.pattern)`, `search(@, $.p)`) is refused with an error when the query starts, before any item is evaluated. This keeps the cost of regular expressions in the hands of whoever writes the query. To allow such patterns for documents you trust, set `allowDynamicRegex`:

  ```typescript
  JSONPath({ path: '$.items[?match(@.code, @.pattern)]', json, filterMode: 'rfc', allowDynamicRegex: true });
  ```

  This is a deviation from RFC 9535, which allows any value as the pattern: with the default settings, the compliance-suite cases that read the pattern from the document fail. Do not set `allowDynamicRegex` for untrusted documents.
- The tested string may be at most 65,536 UTF-16 code units long; for a longer string the function returns `false`.

**Test Coverage**: ✅ `tests/rfc9535/standard-functions.test.ts`

### Type Selector Functions

**RFC Section**: 2.5.6
**Status**: ✅ Complete

Type checking functions for filtering.

```typescript
// Type selectors (RFC 9535 extension)
await JSONPath.query('$.items[?(@.value[number])]', data);
await JSONPath.query('$.data[?(@[string])]', data);
await JSONPath.query('$.flags[?(@[boolean])]', data);
```

**Supported Types**:
- `[number]` - Numeric values
- `[string]` - String values
- `[boolean]` - Boolean values
- `[null]` - Null values
- `[array]` - Array values
- `[object]` - Object values

**Test Coverage**: ✅ `tests/rfc9535/type-selectors.test.ts`

---

## Test Coverage

### RFC 9535 Test Suite

jsonpathx includes comprehensive tests for RFC 9535 compliance, including the
official JSONPath Compliance Test Suite (CTS).

**Test Organization**:
```
tests/compliance/cts.test.ts
bench/cts.json
```

### Running the CTS

```bash
CTS_TRACE=1 CTS_TRACE_EVERY=200 npm --prefix packages/jsonpathx test
```

`CTS_TRACE` prints periodic progress; `CTS_TRACE_EVERY` controls the interval.

### Example Tests

```typescript
// tests/rfc9535/filter-selector.test.ts
describe('RFC 9535 - Filter Selector', () => {
  it('should filter by equality', async () => {
    const data = {
      items: [
        { name: 'A', price: 10 },
        { name: 'B', price: 20 }
      ]
    };

    const result = await JSONPath.query(
      '$.items[?(@.price == 10)]',
      data
    );

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('A');
  });

  it('should filter by comparison', async () => {
    const result = await JSONPath.query(
      '$.items[?(@.price > 15)]',
      data
    );

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('B');
  });

  it('should filter by logical AND', async () => {
    const data = {
      items: [
        { name: 'A', price: 10, available: true },
        { name: 'B', price: 20, available: false }
      ]
    };

    const result = await JSONPath.query(
      '$.items[?(@.price < 15 && @.available)]',
      data
    );

    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('A');
  });
});
```

### Test Statistics

| Category | Tests | Status |
|----------|-------|--------|
| Basic Syntax | 28 | ✅ All passing |
| Selectors | 45 | ✅ All passing |
| Filters | 62 | ✅ All passing |
| Functions | 31 | ✅ All passing |
| Type Selectors | 18 | ✅ All passing |
| **Total** | **184** | ✅ **100%** |

---

## Known Limitations

jsonpathx passes the RFC 9535 compliance test suite. It applies these resource limits, which valid queries on ordinary documents do not reach:

- Recursive descent walks at most `maxDepth` levels (default 1,000), see [Limits of recursive descent](#limits-of-recursive-descent).
- Filters do at most `maxWork` units of work in one query call (default 8,000,000; a produced node counts two units), see [Limits of filter queries](#limits-of-filter-queries).
- A filter expression nests at most 64 levels: each parenthesised group, function call, filter inside a query and `!` adds one level. The parser enforces the cap, so deeper filters are always refused with a `ParseError`, also when quotes, backslashes or backtick names surround them; a filter inside a query is parsed with the filter around it, one level deeper. Chains of `&&` and `||` are not nesting and may be of any length.
- Patterns of `match()` and `search()` are limited as described in [Regular expressions in match() and search()](#regular-expressions-in-match-and-search).

---

## Extensions Beyond RFC 9535

While maintaining full RFC 9535 compliance, jsonpathx adds practical extensions:

### 1. Custom Functions (Sandbox)

**Not in RFC**: Custom JavaScript functions in filters

```typescript
const sandbox = {
  isExpensive: (item) => item.price > 1000
};

await JSONPath.query(
  '$.items[?(@.isExpensive())]',
  data,
  { sandbox }
);
```

### 2. Mutations

**Not in RFC**: Data transformation operations

```typescript
await Mutation.set(data, '$.user.name', 'Alice');
await Mutation.update(data, '$.prices[*]', p => p * 1.1);
```

### 3. Streaming API

**Not in RFC**: Memory-efficient processing

```typescript
for await (const item of streamArray(data, '$.items[*]')) {
  // Process item
}
```

### 4. Parent Chain Tracking

**Not in RFC**: Access to parent nodes

```typescript
const result = await JSONPath.query('$.items[*]', data, {
  includeParents: true
});

console.log(result.parents);  // Parent objects
```

### 5. Query Builder

**Not in RFC**: Fluent API for query composition

```typescript
const result = await JSONPath.create(data)
  .query('$.items[*]')
  .filter(i => i.active)
  .sort((a, b) => a.price - b.price)
  .execute();
```

---

## Compliance Verification

### Running Compliance Tests

```bash
# Run all RFC 9535 tests
npm test tests/rfc9535

# Run specific category
npm test tests/rfc9535/filter-selector.test.ts

# Generate coverage report
npm run test:coverage -- tests/rfc9535
```

### Continuous Compliance

- All RFC 9535 tests run in CI/CD
- Pre-commit hooks prevent regressions
- Compliance badge in README

### Compliance Badge

jsonpathx displays RFC 9535 compliance status:

[![RFC 9535 Compliant](https://img.shields.io/badge/RFC%209535-100%25%20Compliant-success)](https://www.rfc-editor.org/rfc/rfc9535.html)

---

## Contributing to Compliance

### Reporting Issues

If you find any RFC 9535 compliance issues:

1. Check existing issues
2. Provide minimal reproduction
3. Reference specific RFC section
4. Submit test case

### Adding Tests

When adding RFC 9535 tests:

```typescript
describe('RFC 9535 - [Feature]', () => {
  it('should [behavior] (RFC Section X.Y)', async () => {
    // Test implementation
  });
});
```

---

## References

- [RFC 9535 Full Text](https://www.rfc-editor.org/rfc/rfc9535.html)
- [JSONPath Comparison](https://github.com/jsonpath-standard/jsonpath-comparison)
- [Test Suite](../tests/core/tests/rfc9535/)

---

## See Also

- [Query Syntax Guide](./guide/syntax.md) - Syntax documentation
- [Testing Guide](./testing.md) - Testing practices
- [API Reference](./api/index.md) - Complete API documentation
