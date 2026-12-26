/**
 * By default the pattern argument of match() and search() must be a literal written in
 * the query. A pattern taken from the document (or computed) is refused before the
 * query runs, unless the `allowDynamicRegex` option is set. This keeps the cost of
 * regular expressions under the control of whoever writes the query.
 */
import type { FilterNode, PathNode, ScriptNode } from "../ast/index.js";
import { parsePath } from "../parser/index.js";
import { ParseError } from "../parser/errors.js";
import { parsedFilter, standardFilterSyntax, usesStandardFallback } from "../filter/rfc.js";
import { parseSafeExpression } from "../eval/safe.js";
import type { EvalOptions } from "./evaluate.js";
import { BoundedCache, QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS } from "../core/bounded-cache.js";

const regexFunctions = new Set(["match", "search"]);
const checked = new BoundedCache<boolean>("regex policy", QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS);

/**
 * rfc: filters are read as RFC 9535 filters. standardOnly: only the standard ones are
 * (eval is off and filterMode is the default), the others are refused when they run.
 */
type Mode = { rfc: boolean; standardOnly: boolean; safe: boolean; shadowed: Set<string> };

type AnyNode = { type?: unknown; [key: string]: unknown };

function isNode(value: unknown): value is AnyNode {
  return typeof value === "object" && value !== null;
}

function isLiteral(node: unknown): boolean {
  return isNode(node) && node.type === "Literal";
}

// RFC 9535 filter expression tree (filter/rfc.ts).
function rfcExpressionIsLiteralOnly(node: unknown, mode: Mode): boolean {
  if (!isNode(node)) {
    return true;
  }
  switch (node.type) {
    case "Function": {
      const args = Array.isArray(node.args) ? node.args : [];
      if (regexFunctions.has(String(node.name)) && args.length > 1 && !isLiteral(args[1])) {
        return false;
      }
      return args.every((arg) => rfcExpressionIsLiteralOnly(arg, mode));
    }
    case "Path":
      return pathIsLiteralOnly(node.ast as PathNode, { ...mode, rfc: true });
    case "Unary":
      return rfcExpressionIsLiteralOnly(node.expr, mode);
    case "Binary":
      return rfcExpressionIsLiteralOnly(node.left, mode) && rfcExpressionIsLiteralOnly(node.right, mode);
    default:
      return true;
  }
}

// Safe-evaluation tree (eval/safe.ts).
function safeExpressionIsLiteralOnly(node: unknown, shadowed: Set<string>): boolean {
  if (!isNode(node)) {
    return true;
  }
  if (node.type === "Call") {
    const args = Array.isArray(node.args) ? node.args : [];
    const name = String(node.name);
    if (regexFunctions.has(name) && !shadowed.has(name) && args.length > 1 && !isLiteral(args[1])) {
      return false;
    }
  }
  for (const key of ["object", "key", "operand", "left", "right", "test", "consequent", "alternate"]) {
    if (key in node && !safeExpressionIsLiteralOnly(node[key], shadowed)) {
      return false;
    }
  }
  if (Array.isArray(node.args)) {
    return node.args.every((arg) => safeExpressionIsLiteralOnly(arg, shadowed));
  }
  return true;
}

function expressionIsLiteralOnly(segment: FilterNode | ScriptNode, rfcFilter: boolean, mode: Mode): boolean {
  const source = segment.expression;
  try {
    if (rfcFilter && segment.type === "Filter") {
      // Parsed at the filter's own nesting level, once for the query and all its levels.
      // A blank RFC 9535 does not allow makes a filter non-standard, but its pattern is
      // checked here as before, so such a query is still refused before it runs.
      const expr = mode.standardOnly ? standardFilterSyntax(segment) : parsedFilter(segment);
      return expr === null || rfcExpressionIsLiteralOnly(expr, mode);
    }
    if (mode.safe) {
      return safeExpressionIsLiteralOnly(parseSafeExpression(source).root, mode.shadowed);
    }
  } catch {
    // A syntax error is reported by the evaluation itself.
  }
  return true;
}

function pathIsLiteralOnly(ast: PathNode, mode: Mode): boolean {
  const paths = ast.type === "UnionPath" ? ast.paths : [ast];
  for (const path of paths) {
    for (const segment of path.segments) {
      if (segment.type === "Filter") {
        if (!expressionIsLiteralOnly(segment, mode.rfc, mode)) {
          return false;
        }
      } else if (segment.type === "Script") {
        if (!expressionIsLiteralOnly(segment, false, mode)) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Throws a ParseError when a match() or search() call in `path` takes its pattern from
 * anything other than a literal, unless `allowDynamicRegex` is set.
 */
export function assertLiteralRegexPatterns(
  path: string,
  options: EvalOptions & { allowDynamicRegex?: boolean },
  parse: (path: string) => PathNode = parsePath
): void {
  if (options.allowDynamicRegex === true) {
    return;
  }
  // Filters that run as RFC 9535 filters with eval off follow the rules of filterMode 'rfc'.
  const standardOnly = options.filterMode !== "rfc" && usesStandardFallback(options);
  const rfc = options.filterMode === "rfc" || standardOnly;
  const safe = options.eval === "safe" && !options.preventEval;
  if (!rfc && !safe) {
    return;
  }
  if (!path.includes("(") || (!path.includes("match") && !path.includes("search"))) {
    // Neither function is called, so there is nothing to check (and nothing to parse).
    return;
  }
  const sandbox = options.sandbox ?? {};
  const shadowed = new Set([...regexFunctions].filter((name) => safe && Object.prototype.hasOwnProperty.call(sandbox, name)));
  const key = `${rfc ? 1 : 0}${standardOnly ? 1 : 0}${safe ? 1 : 0}${[...shadowed].join(",")}|${path}`;
  let ok = checked.get(key);
  if (ok === undefined) {
    let ast: PathNode | null = null;
    try {
      ast = parse(path);
    } catch {
      ast = null;
    }
    ok = ast === null || pathIsLiteralOnly(ast, { rfc, standardOnly, safe, shadowed });
    checked.set(key, ok);
  }
  if (!ok) {
    throw new ParseError(
      "match() and search() take their pattern from a string literal in the query; " +
        "set the allowDynamicRegex option to allow patterns from the document (unsafe for untrusted documents)",
      0
    );
  }
}
