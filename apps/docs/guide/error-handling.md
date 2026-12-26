# Error Handling

This guide covers common error scenarios and how to handle them.

## Invalid JSONPath

```typescript
import { JSONPath } from '@jsonpathx/jsonpathx';

try {
  JSONPath.parse('$.invalid..path');
} catch (error) {
  console.error('Invalid path:', error.message);
}
```

## Query Errors

```typescript
try {
  const result = await JSONPath.query('$.items[*]', data, {
    eval: 'safe',
    ignoreEvalErrors: true
  });
} catch (error) {
  console.error('Query failed:', error.message);
}
```

## Limit Errors

A query that reaches a resource limit throws instead of exhausting the stack or the heap:

- Recursive descent (`..`) deeper than the `maxDepth` option (default 1,000 levels) throws a `JSONPathLimitError`. Its `option` is `'maxDepth'` and its `limit` the limit that was reached. `ignoreEvalErrors` does not hide it.
- Filters that do more units of work in one query call than the `maxWork` option allows (default 8,000,000; each node a query inside a filter produces counts two units, comparisons and functions count by the size of the values) throw a `JSONPathLimitError` with `option: 'maxWork'`. `ignoreEvalErrors` does not hide it.
- In ordinary queries, a filter expression nested deeper than 64 levels (parenthesised groups, function calls, brackets inside queries and `!`) is refused with a `ParseError`. Some unusual spellings, such as escapes inside backtick names, can still get past this check and reach the old behaviour: a `RangeError` from the call stack, which the caller can catch. A complete cap, enforced by the parser itself, will come in a later release.

```typescript
import { JSONPath, JSONPathLimitError } from '@jsonpathx/jsonpathx';

try {
  JSONPath({ path: '$..id', json: untrusted });
} catch (error) {
  if (error instanceof JSONPathLimitError) {
    console.error(`Document nested deeper than ${error.limit} levels`);
  } else {
    throw error;
  }
}
```

## QueryBuilder Errors

```typescript
// Missing .query() will throw
const builder = JSONPath.create(data);
try {
  await builder.execute();
} catch (error) {
  console.error(error.message);
}
```

## Notes

jsonpathx is JavaScript-only. There is no WASM initialization step; `init()` is a no-op kept for compatibility.
