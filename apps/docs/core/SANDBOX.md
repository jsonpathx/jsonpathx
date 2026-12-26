# Sandbox and Safe Evaluation

## Overview

Filter expressions (`[?(...)]`) and script expressions (`[(...)]`) are evaluated only when the `eval` option allows it:

| `eval` | Behaviour |
|--------|-----------|
| `false` (default) | Standard RFC 9535 filters run without evaluation, as with `filterMode: 'rfc'` (since 0.5.0). JavaScript-style filters and scripts throw `Evaluation is disabled`. Nothing is compiled to JavaScript, so this mode works under a strict Content Security Policy. |
| `'safe'` | Expressions are parsed with the restricted grammar below and run by an interpreter. Nothing is compiled to JavaScript. Use this mode when paths may come from users. |
| `'native'` | Expressions run as JavaScript (`new Function`). **This mode is not sandboxed**: an expression can do anything JavaScript can. Use it only for paths you write yourself. Apps with a strict Content Security Policy (no `'unsafe-eval'`) must not use it. |

The `sandbox` option gives safe expressions access to your own values and functions:

```typescript
import { JSONPath } from '@jsonpathx/jsonpathx';

const data = {
  items: [
    { x: 5, name: 'item1' },
    { x: 15, name: 'item2' },
    { x: 25, name: 'item3' }
  ]
};

const sandbox = {
  limit: 10,
  isLow: (item: any) => item.x < 10,
  inRange: (item: any, min: number, max: number) => item.x >= min && item.x <= max
};

JSONPath({ path: '$.items[?(isLow(@))]', json: data, eval: 'safe', sandbox });
// [{ x: 5, name: 'item1' }]

JSONPath({ path: '$.items[?(inRange(@, 10, 20) && @.name.startsWith("item"))]', json: data, eval: 'safe', sandbox });
// [{ x: 15, name: 'item2' }]

JSONPath({ path: '$.items[?(@.x > limit)].name', json: data, eval: 'safe', sandbox });
// ['item2', 'item3']
```

## Safe evaluation grammar

In `eval: 'safe'` mode an expression may contain only the following. Anything else is refused with an error before any part of the expression runs.

| Element | Accepted form |
|---------|---------------|
| Literals | numbers (`12`, `1.5`, `.5`, `1e3`), strings in `'...'` or `"..."` (escapes `\\ \' \" \n \r \t \b \f \v \0 \xHH \uHHHH \u{H...}`), `true`, `false`, `null`, `undefined`, `NaN`, `Infinity` |
| Context names | `@` (current value), `@parent`, `@property`, `@parentProperty`, `@root`, `@path` |
| Sandbox names | an ASCII identifier that is an own property of `sandbox` |
| Member access | `.name` and `[expression]` |
| Operators | unary `!` `-` `+`; `*` `/` `%` `+` `-`; `<` `<=` `>` `>=`; `==` `!=` `===` `!==`; `&&` `\|\|` `??`; `condition ? a : b`; parentheses |
| Calls | sandbox functions `name(args)`, and the RFC 9535 functions `length()`, `count()`, `value()`, `match()`, `search()` |
| Methods | on strings: `includes`, `startsWith`, `endsWith`, `indexOf`, `toLowerCase`, `toUpperCase`, `trim`; on arrays: `includes`, `indexOf` |

Rules:

- **Members are own data properties.** `.name` and `[key]` read an own data property of an object or array, an index or `length` of a string, or `length` of an array. Inherited members (for example `@.toString`) read as `undefined`. Reading a getter, a function-valued property, or a member of `null`/`undefined` throws.
- **`constructor`, `__proto__` and `prototype` are refused** as member names and as sandbox names, whether written directly or computed (`@[@.key]`).
- **Functions are not data.** A sandbox function can only be called, not passed or read as a value. Sandbox functions are called without `this`, and a call that returns a function throws.
- **No implicit conversion of objects.** Objects and arrays are compared by identity with `==`/`===`, compare as `false` with `<`, `<=`, `>`, `>=`, and give `NaN` in arithmetic. They are never converted to strings or numbers.
- **RFC functions** follow RFC 9535 on a single value: `length(x)` is the number of characters (code points) of a string, the length of an array or the number of keys of an object, otherwise `undefined`; `count(x)` is `0` for `undefined` and `1` otherwise; `value(x)` is `x`; `match()` and `search()` use the I-Regexp rules in [RFC 9535 compliance](../rfc9535-compliance.md#regular-expressions-in-match-and-search).
- **Limits.** An expression may be at most 4,096 characters long and nested at most 64 levels deep.
- There are no loops, assignments, function definitions or global names, so the cost of an expression is bounded by its size and the size of the data.

`filterMode: 'xpath'` filters and script segments `[(...)]` use the same grammar in safe mode, and need `eval` in every filter mode.

### Not part of the grammar

Assignments (`=`, `+=`, `++`), `typeof`, `in`, `instanceof`, `new`, `delete`, `void`, arrow functions and `function`, template literals, regular expression literals and `=~`, comments, the comma operator, array and object literals, optional chaining (`?.`), bitwise operators (`~ & | ^ << >>`), `**`, global names such as `Math`, `JSON`, `Array` or `globalThis`, calls of any other method (for example `@.name.split(' ')`), and non-ASCII identifiers (use `@['naïve']`).

Write a sandbox function for anything else, and call it with the values it needs: `isLow(@)` instead of `isLow(@)`.

## Options

### `sandbox`

Values and functions that safe expressions can use by name.

```typescript
type Sandbox = Record<string, unknown>;
```

### `eval`

- `false`: no evaluation (default); standard RFC 9535 filters still run, as with `filterMode: 'rfc'`
- `'safe'`: restricted grammar, interpreted (see above)
- `'native'`: JavaScript, not sandboxed; trusted paths only

### `ignoreEvalErrors`

Control error handling during function execution:
- `false`: Throw errors (default)
- `true`: Treat errors as `false` (filter out item)

```typescript
const sandbox = {
  mayFail: (item: any) => {
    if (!item.data) {
      throw new Error('Missing data');
    }
    return item.data > 10;
  }
};

// Will throw on error
await JSONPath.query(
  '$.items[?(mayFail(@))]',
  data,
  { eval: 'safe', sandbox }
);

// Will silently filter out items that cause errors
await JSONPath.query(
  '$.items[?(mayFail(@))]',
  data,
  { eval: 'safe', sandbox, ignoreEvalErrors: true }
);
```

## Function Signatures

### Basic Filter Function

```typescript
type FilterFunction = (currentItem: any, ...args: any[]) => boolean;
```

The first parameter is always the current item being evaluated (`@` in the filter expression). Additional parameters are passed from the function call in the JSONPath expression.

### Examples

```typescript
// No arguments
isValid: (item: any) => item.valid === true

// One argument
greaterThan: (item: any, threshold: number) => item.value > threshold

// Multiple arguments
between: (item: any, min: number, max: number) => {
  return item.value >= min && item.value <= max;
}

// Complex logic
matchesCondition: (item: any, type: string, value: any) => {
  switch (type) {
    case 'gt': return item.value > value;
    case 'lt': return item.value < value;
    case 'eq': return item.value === value;
    default: return false;
  }
}
```

## Error Handling

### Function Errors

When a function throws an error:

```typescript
const sandbox = {
  failing: () => {
    throw new Error('Something went wrong');
  }
};

// Default behavior: throw
try {
  await JSONPath.query('$.items[?(failing(@))]', data, { eval: 'safe', sandbox });
} catch (error) {
  console.error(error); // Function 'failing' failed: Something went wrong
}

// With ignoreEvalErrors: filter out
const results = await JSONPath.query(
  '$.items[?(failing(@))]',
  data,
  { eval: 'safe', sandbox, ignoreEvalErrors: true }
);
console.log(results); // []
```

### Validation Errors

Sandbox validation happens before query execution:

```typescript
// Invalid function name
const sandbox = {
  'invalid-name': () => true  // Hyphens not allowed
};

await JSONPath.query(path, data, { eval: 'safe', sandbox });
// Throws: Invalid function name 'invalid-name'

// Reserved name
const sandbox = {
  constructor: () => true
};

await JSONPath.query(path, data, { eval: 'safe', sandbox });
// Throws: Function name 'constructor' is reserved

// Non-function value
const sandbox = {
  notAFunction: 'string'
};

await JSONPath.query(path, data, { eval: 'safe', sandbox });
// Throws: Sandbox entry 'notAFunction' must be a function
```

## Best Practices

### 1. Keep Functions Pure

```typescript
// Good: Pure function
isExpensive: (item: any) => item.price > 100

// Avoid: Side effects
let count = 0;
countItems: (item: any) => {
  count++; // Side effect!
  return true;
}
```

### 2. Use Type Guards

```typescript
hasValidPrice: (item: any) => {
  return typeof item.price === 'number' && item.price > 0;
}
```

### 3. Handle Missing Data

```typescript
checkProperty: (item: any, prop: string) => {
  return item != null && prop in item && item[prop] != null;
}
```

### 4. Descriptive Names

```typescript
// Good
isActiveUser: (user: any) => user.status === 'active'
hasPremiumFeatures: (account: any) => account.tier === 'premium'

// Avoid
check: (item: any) => item.x > 10  // Too generic
f: (item: any) => item.valid        // Unclear
```

### 5. Document Complex Logic

```typescript
const sandbox = {
  /**
   * Checks if item is eligible for discount
   * - Must be in stock
   * - Price must be over $50
   * - Must be in eligible category
   */
  isEligibleForDiscount: (item: any) => {
    return item.inStock &&
           item.price > 50 &&
           ['electronics', 'books'].includes(item.category);
  }
};
```

## Limitations

- Safe expressions accept only the [grammar above](#safe-evaluation-grammar). Logic beyond it belongs in a sandbox function.
- Sandbox functions are your code and run with full privileges: they receive document values as arguments and must not trust them.

## Performance Considerations

### Function Call Overhead

Each function call adds overhead:
- Function wrapping
- Error handling
- Context null-binding

For performance-critical queries:
1. Minimize function calls in filters
2. Use standard operators when possible
3. Consider post-query filtering for complex logic

### Caching Implications

When using `enableCache: true`:
- Cache keys don't include function implementations
- Changing function logic won't invalidate cache
- Disable caching when testing function changes

```typescript
// Development: disable cache
await JSONPath.query(path, data, {
  sandbox,
  enableCache: false
});

// Production: enable cache (after functions are stable)
await JSONPath.query(path, data, {
  sandbox,
  enableCache: true
});
```

## TypeScript Support

### Typed Sandbox

```typescript
import type { Sandbox } from '@jsonpathx/jsonpathx';

interface Item {
  x: number;
  name: string;
  valid: boolean;
}

const sandbox: Sandbox = {
  isValid: (item: Item) => item.valid,
  isLow: (item: Item) => item.x < 10,
  nameMatches: (item: Item, pattern: string) => {
    return new RegExp(pattern).test(item.name);
  }
};
```

### Generic Query Results

```typescript
interface Result {
  x: number;
  name: string;
}

const results = await JSONPath.query<Result>(
  '$.items[?(isValid(@))]',
  data,
  { eval: 'safe', sandbox }
);

// results is Result[]
```

## Examples

### E-commerce Filtering

```typescript
const products = {
  items: [
    { name: 'Laptop', price: 999, category: 'electronics', inStock: true },
    { name: 'Mouse', price: 29, category: 'electronics', inStock: false },
    { name: 'Book', price: 15, category: 'books', inStock: true }
  ]
};

const sandbox = {
  isAffordable: (item: any, budget: number) => {
    return item.price <= budget && item.inStock;
  },
  inCategories: (item: any, ...categories: string[]) => {
    return categories.includes(item.category);
  }
};

// Find affordable electronics and books under $100
const results = await JSONPath.query(
  '$.items[?(isAffordable(@, 100) && inCategories(@, "electronics", "books"))]',
  products,
  { eval: 'safe', sandbox }
);
```

### User Filtering

```typescript
const users = {
  members: [
    { name: 'Alice', age: 30, status: 'active', role: 'admin' },
    { name: 'Bob', age: 25, status: 'inactive', role: 'user' },
    { name: 'Charlie', age: 35, status: 'active', role: 'user' }
  ]
};

const sandbox = {
  isActiveAdmin: (user: any) => {
    return user.status === 'active' && user.role === 'admin';
  },
  ageInRange: (user: any, min: number, max: number) => {
    return user.age >= min && user.age <= max;
  }
};

// Find active admins
const admins = await JSONPath.query(
  '$.members[?(isActiveAdmin(@))]',
  users,
  { eval: 'safe', sandbox }
);

// Find active users aged 25-35
const activeUsers = await JSONPath.query(
  '$.members[?(ageInRange(@, 25, 35) && @.status == "active")]',
  users,
  { eval: 'safe', sandbox }
);
```

## Security Considerations

### Use `eval: 'safe'` for paths you did not write

`eval: 'native'` compiles the expression to JavaScript and is not sandboxed. A path that comes from a user, a request, a file or a database must be run with `eval: 'safe'` (or with `filterMode: 'rfc'` and `eval` left off).

### Don't Trust User Input

Never create sandbox functions from untrusted input:

```typescript
// UNSAFE - Don't do this!
const userFunction = new Function('item', userProvidedCode);
const sandbox = { userFunc: userFunction };

// Safe - Define functions in your code
const sandbox = {
  safePredicate: (item: any) => {
    // Your controlled logic
    return item.value > 10;
  }
};
```

### Validate Function Arguments

```typescript
const sandbox = {
  checkValue: (item: any, threshold: any) => {
    // Validate argument types
    if (typeof threshold !== 'number') {
      throw new Error('threshold must be a number');
    }
    return item.value > threshold;
  }
};
```

### Limit Function Complexity

Avoid functions that:
- Access global state
- Make network requests
- Perform I/O operations
- Have unbounded loops

```typescript
// Good: Simple, bounded logic
isValid: (item: any) => item.status === 'active'

// Avoid: Complex, potentially slow operations
fetchAndCheck: async (item: any) => {
  const data = await fetch(item.url); // Don't do this!
  return data.valid;
}
```

## Contributing

The sandbox feature is under active development. Contributions welcome:

1. engine parser function call recognition
2. engine evaluator function call collection
3. Two-pass evaluation implementation
4. Additional test cases
5. Documentation improvements

See the main CONTRIBUTING.md for guidelines.
