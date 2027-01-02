# Changelog

## 0.5.1 - 2027-01-02

### Fixed
- **Comparisons with a missing value follow RFC 9535.** With default options (standard filters) and with `filterMode: 'rfc'`, a comparison where one side selects nothing (an absent member, a query with no result, or a function result that is Nothing) now gives the results of RFC 9535 section 2.3.5.2.2: `==` is true only when the other side also selects nothing, `!=` is its opposite, `<` and `>` are false, and `<=` and `>=` are true only when both sides select nothing. Before, such a side compared equal to `0` and `-0`: `$.a[?@.y==0]` also matched every element that has no `y`, and `$.a[?@.y!=0]` left them out. Now `$.items[?@.discount == 0]` returns only items whose `discount` is 0, and `$.items[?@.discount != 0]` includes items without `discount`. This holds wherever the filter appears: under `!`, `&&` and `||`, in a filter inside a filter's query, and in mutation functions. Also, `$.absent1 <= $.absent2` is now true, as the RFC's examples say.
- **`length()` of a number, boolean or `null` is Nothing.** As RFC 9535 section 2.4.4 says, `length()` counts only strings, arrays and objects; for any other value, and for a missing one, the result is Nothing instead of 0. So `$[?length(@.n) == 0]` no longer matches elements whose `n` is a number, and `length(@.n) < 1` is false for them.
- **`<=`, `>=`, `<` and `>` for values that are not numbers or strings.** `<` and `>` compare two numbers or two strings only, so `false < true` and `true > false` are now false. For any other pair `<=` and `>=` mean `==`: `@.tags <= @.tags` is now true for equal arrays and objects (and still false for different ones), and `true <= true` stays true. Such comparisons of arrays and objects count toward `maxWork` as `==` does.

These are behaviour changes for queries that relied on the old results. JavaScript-style filters with `eval: 'safe'` or `'native'` and the default filter mode are unchanged: they keep JavaScript semantics, where `undefined == 0` is false and `false < true` is true.

## 0.5.0 - 2026-12-26

### Added
- **`maxWork` option.** Filters may do at most `maxWork` units of work in one query call, counted over all of them; default 8,000,000 (at most about four million nodes, as counted below). Past it the query throws a `JSONPathLimitError` with `option: 'maxWork'` and `limit`, which `ignoreEvalErrors` does not hide. Before, nested filters could make a single query run for hours: 28 nested `$[?…]` filters over a root object with six members, or `@..[?@..[?…]]` chains a few levels deep over a 200-level document. Each such query now ends with the limit error in under two seconds at the default (under half a second for the slowest measured case). Every node such a query produces counts two units, charged before the node is kept, so the work and the memory such a query holds stay bounded (at most four million nodes at the default): its start node, the members a wildcard, slice, union or name selects (a union member by member), the nodes `..` walks, and the targets of filters inside it (the target and its expression), at every depth. Steps whose cost grows with a value's size count as well, also in filters of the query itself: `==` and `!=` on arrays and objects count two units for each pair of members they compare (objects also their member lists), `length()` of an object two units per member, comparing long strings one unit per 64 characters, `match()` and `search()` one unit per 64 characters read plus one per four automaton steps, and compiling a pattern taken from the document its states; with `eval: 'safe'`, string methods, string `+`, string comparisons, `length()` and array `includes()`/`indexOf()` count the same way. Short strings, numbers and simple member paths cost nothing extra. This applies to standard filters with eval off, to `filterMode: 'rfc'` and to mutation functions; JavaScript-style filters with `eval: 'safe'` or `'native'` cannot run queries. Selectors of the query itself, and simple member paths such as `@.price` or `$.limits.max` in a filter, are not counted, so `$..*` or `$.items[?@.price < 10]` on a large document never reach the limit. A very heavy legitimate nested query on a large document can; raise `maxWork` or set it to `Infinity` for it. A value that is not a positive integer or `Infinity` throws a `TypeError`. With `maxWork: Infinity`, and wherever the limit is not reached, results are unchanged. See [Limits of filter queries](./rfc9535-compliance.md#limits-of-filter-queries).

### Changed
- **Breaking for `filterMode: 'rfc'`: filters must be RFC 9535 syntax.** Before, `filterMode: 'rfc'` read the names `@path`, `@parent`, `@property`, `@parentProperty` and `@root` as member names (`@path` as `@.path`), `$name` as `$.name`, and accepted `^`, `~`, type selectors (`@string()` and the others), backtick names and scripts inside filter queries. Such a filter now throws a `ParseError` whose message says it is not RFC 9535 filter syntax, before any of its targets is visited; it is a syntax error, so `ignoreEvalErrors` does not hide it. A filter that does not parse also gets this message, with the parser's reason after it. Filters inside a filter's queries are checked with it, also when the evaluation would never reach them: before, an invalid inner filter such as the one in `$[?@.a[?length(@.*) == 1]]` (non-singular query in `length()`) or `$[?@[?@[?'a']]]` (literal not compared) went unnoticed when no node reached it, and the query gave results or none; now it is refused. The check is the one that decides which filters run without eval (below), so both modes accept the same filters. Like other filter errors it is raised when the filter is reached: a query whose filter gets no input (for example `$.missing[?@path]`) still returns no results. Results of standard filters in `filterMode: 'rfc'` are unchanged. To keep the old reading, write the member out (`@.path`, `$.name`) or use `eval: 'safe'` with the default filter mode.
- **Standard filters run without eval.** With `eval` off (the default) and `preventEval` not set, a filter written in RFC 9535 syntax now returns its RFC 9535 results, as with `filterMode: 'rfc'`, instead of throwing `Evaluation is disabled (eval: false)`. For example `$.store.book[?@.price < 10]` and `$..book[?(@.isbn)]` work with default options. A filter counts as standard when the RFC 9535 filter parser accepts it and every query in it starts with `@` or `$` followed by `.`, `[` or nothing and uses only standard segments. JavaScript-style filters still need `eval`: `===`, method calls, sandbox names, `?:`, the names `@path`, `@parent`, `@property`, `@parentProperty` and `@root`, scripts (`[(...)]`), `^`, `~`, type selectors and backtick names keep throwing, and the message now says to set `eval` or write the filter in standard form (see `filterMode: 'rfc'`). Each filter is parsed and checked once and the nesting cap of 64 levels applies; a filter past the cap is refused as before. `match()` and `search()` in such filters take their pattern from a string literal in the query unless `allowDynamicRegex` is set, as in `filterMode: 'rfc'`: a query such as `$.items[?match(@.s, @.p)]` is now refused with a `ParseError` before it runs, also with `ignoreEvalErrors` (before, it failed with `Evaluation is disabled` when the filter ran, or gave no results with `ignoreEvalErrors`). Results with `eval: 'safe'` or `'native'`, and with `filterMode: 'rfc'` or `'xpath'`, are unchanged; `preventEval: true` still refuses every filter.
- **Filters in a query are checked when they run.** In a query where a standard filter is followed by one that is not standard, such as `$.store.book[?@.price > 100][?(@.title.startsWith('M'))]` with default options, the second filter is refused only once it receives a target; when the filters before it select nothing, the query returns `[]`. This is the same rule as in 0.4.1 and in `filterMode: 'rfc'`.
- **`.length` in standard filters is a member name.** With default options a standard filter reads `@.title.length` as the member named `length`, as RFC 9535 does, not as the length of the string or array: `$.store.book[?@.title.length > 5]` matches nothing on ordinary books. Use `length(@.title)`, or `eval: 'safe'` for JavaScript semantics.
- **Only RFC 9535 blanks in standard filters.** RFC 9535 allows only space, tab, line feed and carriage return as blank space. A filter with any other whitespace outside its string literals (for example U+00A0, U+2028, U+3000 or U+FEFF, as in `$.a[?@\u00a0.x==1]`) is not standard: `filterMode: 'rfc'` refuses it with the "not RFC 9535 filter syntax" error, and with default options it is not run without eval; only `eval: 'native'` can run it (`eval: 'safe'` rejects the character). Before, the parsers skipped such characters and read the filter as standard.
- **`ignoreEvalErrors` with eval off.** Standard filters that used to give no results silently (each evaluation failed and was ignored) now return their matches. Filters that are not standard still give no results.

### Security
- **No code generation outside `eval: 'native'`.** A test watches `new Function` and `eval` while the compliance suite's filter queries run with default options and with `eval: 'safe'`, and requires that neither is called. Applications with a strict Content Security Policy (without `'unsafe-eval'`) can use the default and `'safe'` modes; they must not use `eval: 'native'`.

### Removed
- Internal: the unused second path evaluator in `evaluator/evaluate.ts` (only its options type is kept). It was not part of the public API.

## 0.4.1 - 2026-12-26

### Fixed
- **Filter nesting is capped by the parser itself.** In `filterMode: 'rfc'` a filter nested deeper than 64 levels is now always refused with a `ParseError`, also when escapes inside backtick names, backslashes or quotes would have hidden it from the earlier check; such queries no longer end in a `RangeError` from the call stack. The parser carries its level into every query inside a filter and parses the filters there with it, one level deeper, so the levels are counted where the recursion happens; the separate check is removed. Each parenthesised group, function call, filter inside a query and `!` adds a level, as before. Two things the earlier check counted no longer do, so a few queries it refused near the cap are now accepted: a bracketed selector such as `['a']` inside a query, and the redundant outer parentheses of a filter inside a query (`@[?(...)]` counts as `@[?...]`, as the outermost filter already did). Parse work stays linear in the query length (each of the at most 65 levels reads the text below it once), and a query that names `match()` or `search()` is no longer parsed twice. For a refusal inside a nested query, the position in the error refers to that inner query.

## 0.4.0 - 2026-12-26

### Added
- **`maxDepth` option.** Recursive descent (`..`) walks at most `maxDepth` levels below the node it starts from; default 1,000. A deeper document makes the query throw the new `JSONPathLimitError` (exported, with `option` and `limit`) instead of exhausting the heap or the stack: before, `$..*` on a 100,000-deep document ended the process with an out-of-memory error that cannot be caught. `ignoreEvalErrors` does not hide the error. Set a higher value, or `Infinity`, for trusted deep documents; a value that is not a positive integer or `Infinity` throws a `TypeError`. See [Limits of recursive descent](./rfc9535-compliance.md#limits-of-recursive-descent).

### Fixed
- **Recursive descent stops at cycles.** On a live object with a cycle, `..` no longer runs until the process runs out of memory. A value that is one of its own ancestors stays a member of its parent (`$..*` lists it once at that position) but is not walked again. Only cycles are cut: a value shared by several parents is still walked under each of them, so results for documents without cycles are unchanged.
- **Paths of deep results cost linear time.** Results share their parent's location instead of copying the whole key array at each level, and path strings and pointers are built from the parent's. With `maxDepth` raised above the depth (by default such documents now throw the limit error), `$..*` with `resultType: 'path'` took about 7 seconds on a 10,000-deep document and over 20 seconds on a 20,000-deep one; both now take milliseconds. Path, pointer and parent chain output is unchanged.
- **Internal caches are bounded.** The caches for compiled paths, native and safe filter expressions and the `match()`/`search()` checks drop old entries (least recently used first, approximately) once they hold 1,000 entries or 262,144 characters of keys (the I-Regexp pattern cache keeps its limits and uses the same eviction). Before, the compiled-path and native-expression caches never dropped entries, so every distinct path stayed in memory (about 470 MB for 400,000 distinct paths), and the `match()`/`search()` check cache had no limit on key length.
- **Filter nesting is capped in ordinary queries.** In `filterMode: 'rfc'` a filter nests at most 64 levels: each parenthesised group, function call, bracket (a filter or bracketed selector inside a query) and `!` adds a level. A check reads the filter text once before parsing, so in ordinary queries deeper filters are refused with a `ParseError`, giving the position where the cap is passed, instead of a `RangeError` from the call stack. Some unusual spellings, such as escapes inside backtick names, can still get past this check and reach the old behaviour: a `RangeError` from the call stack, which the caller can catch. A complete cap, enforced by the parser itself, will come in a later release. Long `&&`/`||` chains are not nesting: a filter with thousands of terms now evaluates instead of overflowing the stack.

### Performance
- **Recursive descent is slower on documents with many containers.** The cycle and depth checks cost time for every object and array that `..` walks. Measured against 0.3.2 with the repository benchmark (median of 7 separate processes per side): `$.tree..leaf` on the nested fixture -20%, `$..['sp ace']` on the unicode fixture -15%, `$..value` on the wide fixture -14%, `$..tags.featured` on the synthetic fixture -8%, `$..author` on the small fixture -7%, filters after `..` -6% to -8%. Below 32 levels the ancestors are compared one by one; deeper chains use a set, so `$..*` on a 500-deep chain runs at about half the speed of 0.3.2. Over all 48 benchmark queries the geometric mean is 98% of 0.3.2, because RFC filter queries are faster (+14% to +16%) and recursive descent over the 100 MB fixture is faster (+30%).

## 0.3.2 - 2026-12-26

### Fixed
- **Mutations change exactly the nodes the query selects.** `set`, `update`, `deleteAtPath`, `insert`, `push`, `unshift`, `merge`, `increment`, `decrement` and `toggle` now follow the key arrays the evaluator walked instead of re-reading the normalized path string. Before, a key holding `'`, `\`, an escaped character such as a newline, or an empty name cut the path short, so the parent value was overwritten or deleted, or a new key was added next to the real one. `paths` in the result still lists normalized paths. Mutations also no longer read results from the query cache.
- **Nested selections.** When one selected node lies inside another (for example with `$..*`), the inner node is changed first. `unshift` and `insert` no longer write into the neighbour of a selected node inside a selected array. `set` no longer writes into the value passed to it, and lists every selected node in `paths`. An `update` callback receives a node with its selected descendants already updated. In the default immutable mode, `update`, `increment`, `decrement`, `toggle` and `merge` no longer write into the caller's input: `increment({a: {b: 1}}, "$..*", 10)` changed the input to `{a: {b: 11}}`.
- **`deleteAtPath` removes the selected array elements.** Several elements of one array are removed from the highest index down, and a node selected twice is removed once. Before, each removal shifted the elements still to come: `$.a[0,1]` on `[1, 2, 3, 4]` left `[2, 4]` instead of `[3, 4]`.
- **`createPath` only builds singular paths.** When the query matches nothing, `set` and `update` with `createPath: true` create the node only for a path made of member names and non-negative indexes. Before, a path such as `$.a[*]` or `$.a[-1]` created or overwrote `$.a`.
- **Path utilities escape member names.** `toPathString`, `fromPointer`, `buildPath` (`PathUtils.build`) and `stringifyPath` (`PathUtils.stringify`) escape names with the rules of normalized paths, so a quote in a key can no longer change the path (`fromPointer("/x']..*['y")` gave `$['x']..*['y']`). `fromPointer` and `fromPointerArray` turn a token into an index only when it is in array index form (`0`, `7`, `42`): `/01`, `/` and `/-1` now stay the member names `'01'`, `''` and `'-1'`. `toPathArray` reads quoted names as strings (`$['1abc']` gave `1`), `toPointer` keeps a `$` or `..` key after the root, and `toPathString` writes a name after `..` as `$..name` (it gave `$...name`).

## 0.3.1 - 2026-12-26

0.3.0 was never published: its tag was reserved by an earlier release attempt, so these changes ship as 0.3.1.

### Breaking
- **`eval: 'safe'` uses a restricted expression grammar.** Safe filter and script expressions are parsed and run by an interpreter; they are never compiled to JavaScript. The grammar has literals, the context names (`@`, `@parent`, `@property`, `@parentProperty`, `@root`, `@path`), sandbox names, member access to own data properties, the usual arithmetic, comparison and logical operators, `?:`, calls to sandbox functions and to `length`/`count`/`value`/`match`/`search`, and the string/array methods `includes`, `startsWith`, `endsWith`, `indexOf`, `toLowerCase`, `toUpperCase`, `trim`. Expressions outside it are refused with an error. See [Sandbox and Safe Evaluation](./core/SANDBOX.md#safe-evaluation-grammar) and the migration notes below. `eval: 'native'` is unchanged and remains unsandboxed: use it only for paths you write yourself.
- **Mutation paths refuse prototype keys.** `set`, `update`, `deleteAtPath`, `insert`, `push`, `unshift`, `merge`, `increment`, `decrement` and `toggle` throw when a path names `__proto__`, `constructor` or `prototype`, or when a match lands on a key with one of these names.
- **`match()` and `search()` accept I-Regexp only (RFC 9485).** A pattern outside I-Regexp makes the function return `false`, as RFC 9535 requires. `^` and `$` are ordinary characters, and `match()` tests the whole string also with alternation (`match(@, 'a|ab')` now matches `"ab"`). Patterns are run by the library's own matcher instead of the JavaScript regular expression engine; its running time grows linearly with the length of the tested string. A pattern may be at most 4,096 characters long, nest groups at most 64 deep and compile to at most 256 states, and strings longer than 65,536 UTF-16 code units do not match. By default the pattern must be a string literal in the query: a pattern taken from the document or computed (`match(@.code, @.pattern)`) is refused with an error before the query runs. The new option `allowDynamicRegex` allows such patterns for trusted documents. When `allowDynamicRegex` is set, patterns from the document follow the same rules. See [Regular expressions in match() and search()](./rfc9535-compliance.md#regular-expressions-in-match-and-search).

### Fixed
- The copy that mutation functions make by default keeps a `__proto__` key as an ordinary property; before, the key was lost and the copy's prototype changed.
- `createPath` creates own properties on plain objects and arrays and no longer steps into inherited members such as `toString`.
- String literals work in safe expressions (`@.status == 'active'`); before, words inside string literals were rejected unless the sandbox had an entry with that name.
- Script segments `[(...)]` and `filterMode: 'xpath'` filters follow the same rules as other filters: they need `eval`, and with `eval: 'safe'` they use the safe grammar.
- RFC 9535 compliance: the six caret/dollar cases of the current compliance test suite pass. The vendored suite's two `match` anchor cases are updated to the current upstream text.

### Migrating safe expressions
These forms were accepted by `eval: 'safe'` in 0.2.0 and are refused in 0.3.1:
- Methods other than the listed ones, called on document values, for example `@.isLow()`, `@.name.split(' ')` or `@.price.toFixed(2)`. Put the logic in a sandbox function and call it with the value: `isLow(@)`, `words(@.name)`.
- Assignments, `=~`, `~`, `typeof`, `in`, `instanceof`, `new`, `delete`, `void`, arrow functions, template literals, regular expression literals, comments, the comma operator, array and object literals, optional chaining (`?.`), bitwise operators and `**`.
- Bare `value`, `parent`, `property`, `parentProperty`, `root` and `path`: write `@`, `@parent`, `@property`, `@parentProperty`, `@root` and `@path`.
- Reading inherited members (`@.toString` is now `undefined`), getters and function-valued properties (these throw), and the member names `constructor`, `__proto__` and `prototype` (refused).
- Using a sandbox function as a value (`check(isLow)`), or a sandbox function that returns a function.
- Implicit conversion of objects and arrays: `@.list == 1` and `@.obj + ''` no longer convert the array or object; objects compare by identity, `<`/`>` with an object are `false`, and arithmetic with an object is `NaN`.
- Non-ASCII identifiers (`@.naïve`): use bracket notation, `@['naïve']`.
- Expressions longer than 4,096 characters or nested deeper than 64 levels.

### Migrating match() and search()
- A pattern that is not a string literal in the query (`match(@.code, @.pattern)`, `search(@, $.p)`, or a computed value in a safe expression) is refused by default in every filter mode. Write the pattern into the query, or set `allowDynamicRegex: true` if the documents are trusted.
- Patterns outside I-Regexp, longer than 4,096 characters, nesting groups deeper than 64 or compiling to more than 256 states make the function return `false`. Long counted repetitions such as `[0-9]{1,255}` exceed the state limit.

## 0.2.0 - 2026-11-17

### Breaking
- Node.js 22 or later is required: `engines.node` is now `>=22` (was `>=18`). Node.js 18 and 20 are end-of-life; CI tests 22, 24 and 26.
- The `./umd` and `./umd.min` subpaths are removed from `exports`. They pointed at the browser scripts that set `window.JSONPathX`, which have no exports or types, so importing them gave nothing useful. The files are still published in `dist/`, and the `unpkg`/`jsdelivr` fields still point at `dist/jsonpathx.umd.min.js`. Load them with a `<script>` tag from a CDN instead:
  ```html
  <script src="https://unpkg.com/@jsonpathx/jsonpathx@0.2.0/dist/jsonpathx.umd.min.js"></script>
  <!-- or https://cdn.jsdelivr.net/npm/@jsonpathx/jsonpathx@0.2.0 -->
  ```
  If you imported `@jsonpathx/jsonpathx/umd` through a bundler, import `@jsonpathx/jsonpathx` (the ESM entry) instead.

### Changed
- The docs describe the package as it is: ESM only, with named exports and no default export. `require()` works on Node versions with require(esm) support (20.19+, 22.12+).
- Built and tested with TypeScript 7 and Vite 8. The published ESM output and type declarations are unchanged from 0.1.7.

## 0.1.7 - 2026-11-16

### Changed
- `repository` metadata now includes `directory: packages/jsonpathx`, so npm links to the package folder.
- `sideEffects` marks only the UMD bundles (`dist/*.umd*.js`) as side-effectful, so bundlers can tree-shake the ESM entry while keeping `import "@jsonpathx/jsonpathx/umd"`.
- Published from GitHub Actions with npm trusted publishing, so the release carries npm provenance.

### Fixed
- `LICENSE` is now included in the published package.
- README links on npm now point to the docs site and GitHub instead of repository-relative paths, and the browser (UMD/CDN) snippet is back.

## 0.1.6 - 2026-02-09

### Added
- Benchmark-leading performance across the current suite (44/48 query wins).

### Changed
- Faster evaluators with value-only fast paths, reduced path tracking, and optimized recursive traversal.
- Compiled eval filters now bypass per-element overhead for native eval cases.

### Fixed
- Recursive traversal ordering to preserve jsonpath-plus compatibility.

## 0.1.5 - 2026-02-09

### Added
- RFC 9535 CTS coverage wired to the official compliance test suite.
- Expanded benchmark coverage with wide objects, large arrays, and Unicode-heavy datasets.
- New benchmark queries for RFC filters, reverse slices, and heavier eval paths.

### Fixed
- RFC filter semantics around negative-step slices, whitespace, and scalar filter targets.
- `match`/`search` regex behavior to match RFC dot semantics and Unicode classes.
- Parser snapshot stability by normalizing short filter expressions.

## 0.1.4 - 2026-02-08

### Added
- UMD/global build for browser usage with `window.JSONPathX` and CDN-friendly artifacts.
- `unpkg`/`jsdelivr` package metadata to make CDN targeting frictionless.
- Quick-start UMD example in the docs and package README for copy-paste browser usage.
- Playground link in the docs home hero for instant experimentation.

### Changed
- Build pipeline now produces both ESM TypeScript outputs and browser UMD bundles in one pass.

## 0.1.3 - 2026-02-08

### Fixed
- Ensure TypeScript declaration files are shipped in the npm package (dist/*.d.ts).
- Add a publish-time build hook so the package always includes compiled artifacts.
- Tighten npm packaging to include only dist, README, and LICENSE for predictable installs.

## 0.1.2 - 2026-02-08

### Fixed
- Library entry point to ensure packages load correctly.

## 0.1.1 - 2026-02-07

### Added
- README content for initial package usage guidance.

### Fixed
- Package naming to align with published artifacts.

## 0.1.0 - 2026-02-06

### Added
- Initial public release of jsonpathx.
- RFC 9535-compliant JSONPath engine with jsonpath-plus extensions and options.
- Path utilities (normalize, parse, stringify, pointer helpers, parent/append, comparisons).
- QueryBuilder enhancements (build(), unique(keyFn?), additional helpers).
- Result formatter helpers and expanded result type support.
- Built-in query cache with stats and TTL/max size reporting.
- Benchmarks with JSON output and docs integration.
- VitePress documentation site, migration guides, and performance pages.

### Changed
- Documentation structure consolidated under apps/docs with updated API, guide, and migration content.
- Benchmarks detect LFS pointer data and skip large dataset when unavailable in CI.

### Fixed
- Docs build stability in CI and VitePress mark.js resolution.
