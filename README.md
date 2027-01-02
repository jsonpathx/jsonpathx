# jsonpathx

> Modern, high-performance JSONPath library with RFC 9535 compliance and jsonpath-plus compatibility

[![Docs](https://img.shields.io/badge/Documentation-jsonpathx-blue?logo=github)](https://jsonpathx.github.io/jsonpathx/)
[![CI](https://github.com/jsonpathx/jsonpathx/actions/workflows/pages.yml/badge.svg)](https://github.com/jsonpathx/jsonpathx/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

# Interactive JSONPath Playground 🛝
Try out JSONPath queries in your browser with the interactive playground:
https://jsonpathx-playground.vercel.app/

## Why jsonpathx? ⚡

jsonpathx is a next-generation JSONPath library that combines standards compliance with a practical, developer-friendly API. It is actively maintained and focused on real-world performance.

The motivation is driven by jsonpath and jsonpath-plus. Both libraries are no longer maintained, so jsonpathx exists to keep development alive, add new features, and make JSONPath tooling more robust.

- **RFC 9535 compliant** - implements the official JSONPath standard
- **jsonpath-plus compatible** - supports jsonpath-plus extensions and options
- **TypeScript-first** - comprehensive type safety
- **Fluent builder API** - chainable query composition
- **Multiple result formats** - values, paths, pointers, parents, and more
- **Caching built in** - LRU with TTL support

## Installation 📦

```bash
npm install @jsonpathx/jsonpathx
```

jsonpathx is an ES module package (named exports, no default export). It needs Node.js 22 or later. CommonJS code can `require()` it on Node.js 22.12+, which loads ES modules through `require(esm)`; on 22.0–22.11 use `await import('@jsonpathx/jsonpathx')`. See [Module Formats](https://jsonpathx.github.io/jsonpathx/module-formats).

### Browser (UMD / Global)

```html
<script src="https://unpkg.com/@jsonpathx/jsonpathx/dist/jsonpathx.umd.min.js"></script>
<script>
  const { JSONPath } = window.JSONPathX;
  JSONPath.query('$.items[*]', { items: [1, 2, 3] }).then(console.log);
</script>
```

The UMD bundles are served from a CDN URL (unpkg, or `https://cdn.jsdelivr.net/npm/@jsonpathx/jsonpathx`); they are not entry points in `exports`, so don't `import` them.

## Quick Start 🚀

### Basic Usage ✨

```typescript
import { JSONPath } from '@jsonpathx/jsonpathx';

const data = {
  store: {
    book: [
      { title: 'Sayings of the Century', price: 8.95 },
      { title: 'Moby Dick', price: 8.99 },
      { title: 'The Lord of the Rings', price: 22.99 }
    ],
    bicycle: { color: 'red', price: 19.95 }
  }
};

const titles = await JSONPath.query('$.store.book[*].title', data);
// ['Sayings of the Century', 'Moby Dick', 'The Lord of the Rings']

const cheapBooks = await JSONPath.query('$.store.book[?(@.price < 10)]', data);
// [{ title: 'Sayings of the Century', price: 8.95 }, { title: 'Moby Dick', price: 8.99 }]

const paths = await JSONPath.paths('$.store.book[*].title', data);
// ['$.store.book[0].title', '$.store.book[1].title', '$.store.book[2].title']
```

### Fluent Builder API 🧩

```typescript
import { JSONPath } from '@jsonpathx/jsonpathx';

const result = await JSONPath.create(data)
  .query('$.store.book[*]')
  .filter(book => book.price < 10)
  .sort((a, b) => a.price - b.price)
  .map(book => book.title)
  .take(5)
  .execute();
// ['Sayings of the Century', 'Moby Dick']
```

### Type Selectors 🧪

```typescript
const mixedData = {
  items: [1, "two", 3, "four", null, true, { key: "value" }, [1, 2]]
};

await JSONPath.query('$.items[?(@number())]', mixedData);
await JSONPath.query('$.items[?(@string())]', mixedData);
await JSONPath.query('$.items[?(@scalar())]', mixedData);
```

### Filters and Evaluation 🔍

Standard RFC 9535 filters run with the default options; nothing is evaluated as JavaScript:

```typescript
await JSONPath.query('$.store.book[?@.price < 10].title', data);
await JSONPath.query("$.store.book[?match(@.title, 'M.*')]", data);
```

In a standard filter `@.title.length` is the member named `length`, as in RFC 9535, not the length of the title: write `length(@.title)`, or use `eval: 'safe'` for JavaScript semantics.

Comparisons in standard filters follow RFC 9535: a missing member equals only another missing value, so `$.items[?@.discount == 0]` does not match items without `discount`, and `length()` of a number is not 0 but no value. With `eval: 'safe'` or `'native'`, comparisons keep JavaScript semantics.

JavaScript-style filters (`@.title.startsWith('M')`, `===`, `@path`, `@parent`, `@property`, `@root`, sandbox names) and scripts (`[(@.length-1)]`) need the `eval` option and otherwise throw `Evaluation is disabled`:

- `filterMode: 'rfc'` reads every filter as an RFC 9535 filter (no `eval` needed). It takes only RFC 9535 syntax inside filters: since 0.5.0 a filter that uses `@path`, `@parent`, `@property`, `@parentProperty`, `@root`, `$name`, `^`, `~`, type selectors, backtick names or scripts throws a `ParseError` ("not RFC 9535 filter syntax") when it is reached, also with `ignoreEvalErrors`, instead of being read as a member name such as `@.path`. Extensions outside filters, such as `$.a[0]^`, are unchanged.
- `eval: 'safe'` runs JavaScript-style expressions with a restricted interpreter; use it when paths may come from users.
- `eval: 'native'` runs them as JavaScript (`new Function`). It is not sandboxed: use it only for paths you write yourself. Apps with a strict Content Security Policy (no `'unsafe-eval'`) must not use `eval: 'native'`; the default and `'safe'` modes never generate code.

See [Sandbox and Safe Evaluation](https://jsonpathx.github.io/jsonpathx/core/SANDBOX).

### Limits 🛡️

Two limits bound what a query may do on untrusted documents or for untrusted users: how deep `..` walks, and how much work filters do (queries inside filters, comparisons, functions). Selectors in the query's own path are not counted by `maxWork`, so a query such as `$[0,0,0][0,0,0]` with very long unions can still select many nodes. Past a limit the query throws a `JSONPathLimitError` (with `option` and `limit`), which `ignoreEvalErrors` does not hide:

| Option | Default | Limits |
|--------|---------|--------|
| `maxDepth` | `1000` | Levels recursive descent (`..`) may walk below the node it starts from |
| `maxWork` | `8_000_000` | Work filters may do in one query call: nodes visited by queries inside them (`$[?@..[?@.a]]`, `count($[*])`), comparisons and functions by size; selectors in the query's own path are not counted |

Both take a positive integer, or `Infinity` to turn the limit off.

## Extended Syntax ➕

jsonpathx implements all RFC 9535 features plus jsonpath-plus extensions like:

- OR operator: `$.store.book | $.store.bicycle`
- Grouping: `$.store.(book, bicycle)`
- XPath-style filters: `$..book[?~@.price<10].author`

## Performance 🏎️

See the benchmark results generated by the repo scripts (current suite shows jsonpathx leading most queries):

- [Benchmark results on the docs site](https://jsonpathx.github.io/jsonpathx/bench)
- [`bench/results.md`](https://github.com/jsonpathx/jsonpathx/blob/main/bench/results.md)

## API Overview 🧭

### JSONPath Class 🧱

```typescript
await JSONPath.query(path, data, options)
await JSONPath.paths(path, data)
await JSONPath.pointers(path, data)
await JSONPath.parents(path, data)

JSONPath.create(data).query(path).filter(...).execute()

JSONPath.enableCache({ maxSize: 100, ttl: 60000 })
JSONPath.clearCache()
JSONPath.getCacheStats()
```

### Result Types 🎯

```typescript
resultType: 'value'
resultType: 'path'
resultType: 'pointer'
resultType: 'parent'
resultType: 'parentProperty'
resultType: 'all'
```

## Documentation 📚

- [Guide and API docs](https://jsonpathx.github.io/jsonpathx/) (source in [`apps/docs`](https://github.com/jsonpathx/jsonpathx/tree/main/apps/docs))
- Benchmarks: [`bench/results.md`](https://github.com/jsonpathx/jsonpathx/blob/main/bench/results.md)
- [Migration from jsonpath-plus](https://jsonpathx.github.io/jsonpathx/migration/from-jsonpath-plus)

## Development 🛠️

```bash
npm install
npm test
npm run bench
npm run docs:build
```

## Contributing 🤝

See [`CONTRIBUTION.md`](https://github.com/jsonpathx/jsonpathx/blob/main/CONTRIBUTION.md) for contribution guidelines.

## License 📜

MIT License - see [`LICENSE`](https://github.com/jsonpathx/jsonpathx/blob/main/LICENSE).
