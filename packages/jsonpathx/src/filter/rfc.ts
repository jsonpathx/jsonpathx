import type { FilterNode, PathNode, PathRootNode, RecursiveNode, ScriptNode, SegmentNode, SelectorNode, TypeSelectorNode } from "../ast/index.js";
import { parsePath } from "../parser/index.js";
import { splitsOnlyAtSelectorLists } from "../parser/normalize.js";
import { ParseError } from "../parser/errors.js";
import type { EvalContext } from "../evaluator/context.js";
import {
  createRootContext,
  createChildContext,
  createParentContext,
  createSameStepContext
} from "../evaluator/context.js";
import { MEMBER_WORK, NODE_WORK, chargeChars, chargeWork, isLimitError } from "../evaluator/limits.js";
import { forEachDescendant } from "../evaluator/recursive.js";
import { applySelector } from "../evaluator/selectors.js";
import { matchesTypeSelector } from "../evaluator/types.js";
import { evaluateExpression as evaluateScript } from "../eval/index.js";
import { iregexpMatch, iregexpSearch } from "./iregexp.js";
import type { EvalOptions } from "../evaluator/evaluate.js";

type FilterExpression =
  | { type: "Literal"; value: unknown }
  | { type: "Path"; path: string; ast: PathNode; singular: boolean; scope: "root" | "current" }
  | { type: "Function"; name: string; args: FilterExpression[] }
  | { type: "Unary"; operator: "!"; expr: FilterExpression }
  | {
      type: "Binary";
      operator: "&&" | "||" | "==" | "!=" | "<" | "<=" | ">" | ">=";
      left: FilterExpression;
      right: FilterExpression;
    };

type ValueResult =
  | { kind: "nothing" }
  | { kind: "scalar"; value: unknown; fromPath?: boolean }
  | { kind: "list"; values: unknown[]; fromPath?: boolean };

const NOTHING: ValueResult = { kind: "nothing" };

const comparisonOperators = new Set(["==", "!=", "<", "<=", ">", ">="]);
const logicalOperators = new Set(["&&", "||"]);

const functionsRequiringComparison = new Set(["length", "count", "value"]);
/** Parsed filters, or the error their parse gave, so a filter is parsed at most once. */
const filterExpressionCache = new WeakMap<FilterNode, FilterExpression | { error: unknown }>();

/**
 * Most levels of nesting in a filter. Each parenthesised group, function call, bracket
 * inside a query (a filter or a bracketed selector) and `!` adds one level.
 */
export const MAX_FILTER_NESTING = 64;

/**
 * Work counter for tests: characters read by the filter parser and the parsing of
 * queries inside filters.
 */
export const filterParseWork = { units: 0 };

/**
 * Parses a filter expression that starts at nesting level `startDepth` (0 for a filter
 * of the query itself). Filters inside the queries it contains are parsed with it, one
 * level deeper, so the parser refuses nesting past MAX_FILTER_NESTING wherever it is.
 */
export function parseFilterExpression(source: string, startDepth = 0): FilterExpression {
  if (startDepth > MAX_FILTER_NESTING) {
    throw nestingError(0);
  }
  filterParseWork.units += source.length;
  const parser = new FilterParser(source, startDepth);
  const expr = parser.parseExpression();
  parser.skipWhitespace();
  if (!parser.isAtEnd()) {
    throw new ParseError("Unexpected token in filter expression", parser.index);
  }
  validateFunctionUsage(expr, false);
  validateBooleanExpression(expr);
  return expr;
}

export function evaluateFilterExpression(
  expr: FilterExpression,
  context: EvalContext,
  root: unknown,
  options: EvalOptions
): boolean {
  const result = evaluateExpression(expr, context, root, options);
  return toBoolean(result);
}

function evaluateExpression(
  expr: FilterExpression,
  context: EvalContext,
  root: unknown,
  options: EvalOptions
): ValueResult {
  switch (expr.type) {
    case "Literal":
      return { kind: "scalar", value: expr.value };
    case "Path":
      return evaluatePathExpression(expr, context, root, options);
    case "Function":
      return evaluateFunctionExpression(expr, context, root, options);
    case "Unary": {
      const value = evaluateExpression(expr.expr, context, root, options);
      return { kind: "scalar", value: !toBoolean(value) };
    }
    case "Binary":
      if (logicalOperators.has(expr.operator)) {
        const left = evaluateExpression(expr.left, context, root, options);
        const leftBool = toBoolean(left);
        if (expr.operator === "&&") {
          if (!leftBool) {
            return { kind: "scalar", value: false };
          }
          const right = evaluateExpression(expr.right, context, root, options);
          return { kind: "scalar", value: leftBool && toBoolean(right) };
        }
        if (expr.operator === "||") {
          if (leftBool) {
            return { kind: "scalar", value: true };
          }
          const right = evaluateExpression(expr.right, context, root, options);
          return { kind: "scalar", value: leftBool || toBoolean(right) };
        }
      }
      if (comparisonOperators.has(expr.operator)) {
        const left = evaluateExpression(expr.left, context, root, options);
        const right = evaluateExpression(expr.right, context, root, options);
        return { kind: "scalar", value: compareValues(expr.operator, left, right) };
      }
      return { kind: "scalar", value: false };
    default:
      return { kind: "scalar", value: false };
  }
}

function evaluatePathExpression(
  expr: Extract<FilterExpression, { type: "Path" }>,
  context: EvalContext,
  root: unknown,
  options: EvalOptions
): ValueResult {
  const base = expr.scope === "root" ? root : context.value;
  const fast = resolveSimplePathValue(expr.ast, base);
  if (fast) {
    return fast;
  }
  const evalOptions: EvalOptions = {
    ...options,
    filterMode: "rfc",
    parent: context.parent,
    parentProperty: context.parentProperty
  };
  const contexts = evaluatePath(expr.ast, base, evalOptions);
  if (expr.singular) {
    if (contexts.length === 0) {
      return NOTHING;
    }
    return { kind: "scalar", value: contexts[0]?.value, fromPath: true };
  }
  const values = contexts.map((item) => item.value);
  return { kind: "list", values, fromPath: true };
}

function resolveSimplePathValue(ast: PathNode, base: unknown): ValueResult | null {
  if (ast.type === "UnionPath") {
    return null;
  }
  let current: unknown = base;
  for (const segment of ast.segments) {
    switch (segment.type) {
      case "Root":
      case "Current":
        continue;
      case "Child":
        switch (segment.selector.type) {
          case "IdentifierSelector": {
            if (!current || typeof current !== "object" || Array.isArray(current)) {
              return NOTHING;
            }
            const record = current as Record<string, unknown>;
            if (!Object.prototype.hasOwnProperty.call(record, segment.selector.name)) {
              return NOTHING;
            }
            current = record[segment.selector.name];
            continue;
          }
          case "IndexSelector": {
            if (!Array.isArray(current)) {
              return NOTHING;
            }
            const index =
              segment.selector.index < 0
                ? current.length + segment.selector.index
                : segment.selector.index;
            if (index < 0 || index >= current.length) {
              return NOTHING;
            }
            current = current[index];
            continue;
          }
          default:
            return null;
        }
      default:
        return null;
    }
  }
  return { kind: "scalar", value: current, fromPath: true };
}

function evaluateFunctionExpression(
  expr: Extract<FilterExpression, { type: "Function" }>,
  context: EvalContext,
  root: unknown,
  options: EvalOptions
): ValueResult {
  const args = expr.args.map((arg) => evaluateExpression(arg, context, root, options));
  switch (expr.name) {
    case "length":
      return { kind: "scalar", value: evaluateLength(args[0] ?? NOTHING) };
    case "count":
      return { kind: "scalar", value: evaluateCount(expr.args[0], context, root, options) };
    case "value":
      return evaluateValue(expr.args[0], context, root, options);
    case "match":
      return { kind: "scalar", value: evaluateMatch(args[0] ?? NOTHING, args[1] ?? NOTHING) };
    case "search":
      return { kind: "scalar", value: evaluateSearch(args[0] ?? NOTHING, args[1] ?? NOTHING) };
    default:
      throw new ParseError(`Unknown function: ${expr.name}`, 0);
  }
}

function evaluateLength(arg: ValueResult): number {
  if (arg.kind === "nothing") {
    return 0;
  }
  if (arg.kind === "list") {
    throw new ParseError("length() cannot accept non-singular queries", 0);
  }
  const value = arg.value;
  if (typeof value === "string") {
    return value.length;
  }
  if (Array.isArray(value)) {
    return value.length;
  }
  if (value && typeof value === "object") {
    const count = Object.keys(value as Record<string, unknown>).length;
    chargeWork(count * MEMBER_WORK);
    return count;
  }
  return 0;
}

function evaluateCount(
  arg: FilterExpression | undefined,
  context: EvalContext,
  root: unknown,
  options: EvalOptions
): number {
  if (!arg || arg.type !== "Path") {
    throw new ParseError("count() requires a query argument", 0);
  }
  const base = arg.scope === "root" ? root : context.value;
  const evalOptions: EvalOptions = { ...options, filterMode: "rfc" };
  const contexts = evaluatePath(arg.ast, base, evalOptions);
  return contexts.length;
}

function evaluateValue(
  arg: FilterExpression | undefined,
  context: EvalContext,
  root: unknown,
  options: EvalOptions
): ValueResult {
  if (!arg || arg.type !== "Path") {
    throw new ParseError("value() requires a query argument", 0);
  }
  const base = arg.scope === "root" ? root : context.value;
  const evalOptions: EvalOptions = { ...options, filterMode: "rfc" };
  const contexts = evaluatePath(arg.ast, base, evalOptions);
  if (contexts.length !== 1) {
    return NOTHING;
  }
  return { kind: "scalar", value: contexts[0]?.value };
}

function evaluateMatch(left: ValueResult, right: ValueResult): boolean {
  return iregexpMatch(resolveScalar(left), resolveScalar(right));
}

function evaluateSearch(left: ValueResult, right: ValueResult): boolean {
  return iregexpSearch(resolveScalar(left), resolveScalar(right));
}

function resolveScalar(value: ValueResult): unknown {
  if (value.kind === "scalar") {
    return value.value;
  }
  return undefined;
}

/**
 * Charges each pair of members it compares (MEMBER_WORK units), the member lists of
 * objects, and long strings by length, to the work budget.
 */
function isDeepEqual(left: unknown, right: unknown): boolean {
  if (typeof left === "string") {
    if (typeof right !== "string") {
      return false;
    }
    if (left.length === right.length) {
      chargeChars(left.length);
    }
    return left === right;
  }
  if (Object.is(left, right)) {
    return true;
  }
  if (typeof left !== typeof right) {
    return false;
  }
  if (left == null || right == null) {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right)) {
      return false;
    }
    if (left.length !== right.length) {
      return false;
    }
    chargeWork(left.length * MEMBER_WORK);
    for (let i = 0; i < left.length; i += 1) {
      if (!isDeepEqual(left[i], right[i])) {
        return false;
      }
    }
    return true;
  }
  if (typeof left === "object") {
    if (Array.isArray(right)) {
      return false;
    }
    const leftKeys = Object.keys(left as Record<string, unknown>);
    const rightKeys = Object.keys(right as Record<string, unknown>);
    // Listing both sides' members, then comparing each pair.
    chargeWork(leftKeys.length + rightKeys.length);
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    chargeWork(leftKeys.length * MEMBER_WORK);
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) {
        return false;
      }
      if (
        !isDeepEqual(
          (left as Record<string, unknown>)[key],
          (right as Record<string, unknown>)[key]
        )
      ) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function toBoolean(value: ValueResult): boolean {
  if (value.kind === "nothing") {
    return false;
  }
  if (value.kind === "list") {
    return value.values.length > 0;
  }
  if (value.fromPath) {
    return true;
  }
  return Boolean(value.value);
}

function compareValues(
  operator: Extract<FilterExpression, { type: "Binary" }>["operator"],
  left: ValueResult,
  right: ValueResult
): boolean {
  if (left.kind === "list" || right.kind === "list") {
    throw new ParseError("Non-singular query in comparison", 0);
  }
  const leftMissing = left.kind === "nothing";
  const rightMissing = right.kind === "nothing";

  if (leftMissing || rightMissing) {
    if (operator === "==" && ((leftMissing && isZero(right)) || (rightMissing && isZero(left)))) {
      return true;
    }
    if (operator === "!=" && ((leftMissing && isZero(right)) || (rightMissing && isZero(left)))) {
      return false;
    }
    if (operator === "==") {
      return leftMissing && rightMissing;
    }
    if (operator === "!=") {
      return leftMissing !== rightMissing;
    }
    return false;
  }

  const leftValue = left.value;
  const rightValue = right.value;

  if (typeof leftValue === "number" && typeof rightValue === "number") {
    if (operator === "==") {
      return leftValue === rightValue || (leftValue === 0 && rightValue === 0);
    }
    if (operator === "!=") {
      return !(leftValue === rightValue || (leftValue === 0 && rightValue === 0));
    }
  } else {
    if (operator === "==") {
      return isDeepEqual(leftValue, rightValue);
    }
    if (operator === "!=") {
      return !isDeepEqual(leftValue, rightValue);
    }
  }

  if (leftValue === null && rightValue === null) {
    return operator === "<=" || operator === ">=";
  }

  if (typeof leftValue !== typeof rightValue) {
    return false;
  }

  if (typeof leftValue === "number" && typeof rightValue === "number") {
    if (operator === "<") return leftValue < rightValue;
    if (operator === "<=") return leftValue <= rightValue;
    if (operator === ">") return leftValue > rightValue;
    if (operator === ">=") return leftValue >= rightValue;
  }

  if (typeof leftValue === "string" && typeof rightValue === "string") {
    chargeChars(Math.min(leftValue.length, rightValue.length));
    if (operator === "<") return leftValue < rightValue;
    if (operator === "<=") return leftValue <= rightValue;
    if (operator === ">") return leftValue > rightValue;
    if (operator === ">=") return leftValue >= rightValue;
  }

  if (typeof leftValue === "boolean" && typeof rightValue === "boolean") {
    const leftNum = leftValue ? 1 : 0;
    const rightNum = rightValue ? 1 : 0;
    if (operator === "<") return leftNum < rightNum;
    if (operator === "<=") return leftNum <= rightNum;
    if (operator === ">") return leftNum > rightNum;
    if (operator === ">=") return leftNum >= rightNum;
  }

  return false;
}

function isZero(value: ValueResult): boolean {
  return value.kind === "scalar" && value.value === 0;
}

/**
 * Evaluates a query inside a filter expression or function argument. Every node it
 * visits is charged to the query's work budget (the maxWork option) as it is produced:
 * its start node, the nodes each selector picks, the nodes `..` walks and the targets
 * of its filters. Charging before a node joins the result keeps the result within the
 * budget, so fan-out (unions repeated in a query) cannot grow it without limit.
 */
function evaluatePath(ast: PathNode, json: unknown, options: EvalOptions): EvalContext[] {
  if (ast.type === "UnionPath") {
    return ast.paths.flatMap((path) => evaluatePath(path, json, options));
  }
  const root = json;
  // Only the values of these nodes are used, so their locations are not built unless a
  // script in the query can read them.
  const trackPath = hasScript(ast);
  chargeWork(NODE_WORK);
  let contexts: EvalContext[] = [createRootContext(json, options.parent, options.parentProperty, trackPath)];
  for (const segment of ast.segments) {
    contexts = applySegment(segment, contexts, options, root, trackPath);
    // Selectors, `..` and filters charge while they produce nodes; `$` and `@` produce
    // nothing new; the rest produce at most one node per node they get.
    if (
      segment.type !== "Child" &&
      segment.type !== "Recursive" &&
      segment.type !== "Filter" &&
      segment.type !== "Current" &&
      segment.type !== "Root"
    ) {
      chargeWork(contexts.length * NODE_WORK);
    }
    if (contexts.length === 0) {
      break;
    }
  }
  return contexts;
}

/** Queries that contain a script segment, which may read node locations. */
const scriptCache = new WeakMap<PathNode, boolean>();

function hasScript(ast: PathNode): boolean {
  let result = scriptCache.get(ast);
  if (result === undefined) {
    result =
      ast.type === "UnionPath"
        ? ast.paths.some((path) => hasScript(path))
        : ast.segments.some((segment) => segment.type === "Script");
    scriptCache.set(ast, result);
  }
  return result;
}

function applySegment(
  segment: SegmentNode,
  contexts: EvalContext[],
  options: EvalOptions,
  root: unknown,
  trackPath: boolean
): EvalContext[] {
  switch (segment.type) {
    case "Root":
      return contexts.map(() => createRootContext(root, options.parent, options.parentProperty, trackPath));
    case "Current":
      return contexts;
    case "Child":
      return selectCharged(contexts, segment.selector);
    case "Recursive":
      return applyRecursive(segment, contexts, options);
    case "Filter":
      return applyFilter(segment, contexts, options, root);
    case "Script":
      return applyScript(segment, contexts, options, root);
    case "Parent":
      return applyParent(contexts);
    case "PropertyName":
      return applyPropertyName(contexts);
    case "TypeSelector":
      return applyTypeSelector(segment, contexts);
    default:
      return contexts;
  }
}

function applyRecursive(segment: RecursiveNode, contexts: EvalContext[], options: EvalOptions) {
  const descendants: EvalContext[] = [];
  for (const context of contexts) {
    forEachDescendant(
      context,
      (descendant) => {
        chargeWork(NODE_WORK);
        descendants.push(descendant);
      },
      options
    );
  }
  const selector = segment.selector;
  if (!selector) {
    return descendants;
  }
  return selectCharged(descendants, selector);
}

/**
 * Applies `selector` to each context and charges every node it picks before adding it
 * to the result. A union is applied one member at a time, so no single step builds
 * more than one container's worth of nodes before it is charged.
 */
function selectCharged(contexts: EvalContext[], selector: SelectorNode): EvalContext[] {
  const results: EvalContext[] = [];
  const items = selector.type === "UnionSelector" ? selector.items : null;
  for (const context of contexts) {
    if (items === null) {
      addCharged(results, applySelector(context, selector));
      continue;
    }
    for (const item of items) {
      addCharged(results, applySelector(context, item));
    }
  }
  return results;
}

function addCharged(results: EvalContext[], selected: EvalContext[]): void {
  chargeWork(selected.length * NODE_WORK);
  for (const entry of selected) {
    results.push(entry);
  }
}

/**
 * Work units for one target of a filter inside a query: the target is created and the
 * filter expression runs for it, which costs about two plain node visits.
 */
const FILTER_TARGET_WORK = 2;

function applyFilter(
  segment: FilterNode,
  contexts: EvalContext[],
  options: EvalOptions,
  root: unknown
): EvalContext[] {
  const expr = parsedFilter(segment);
  return contexts.flatMap((context) => {
    const targets = expandFilterTargets(context);
    chargeWork(targets.length * FILTER_TARGET_WORK);
    const matches: EvalContext[] = [];
    for (const target of targets) {
      try {
        if (evaluateFilterExpression(expr, target, root, options)) {
          matches.push(target);
        }
      } catch (error) {
        if (options.ignoreEvalErrors && !isLimitError(error)) {
          continue;
        }
        throw error;
      }
    }
    return matches;
  });
}

function applyScript(
  segment: ScriptNode,
  contexts: EvalContext[],
  options: EvalOptions,
  root: unknown
): EvalContext[] {
  return contexts.flatMap((context) => {
    let result: unknown;
    try {
      result = evaluateScript(segment.expression, context, root, options);
    } catch (error) {
      if (options.ignoreEvalErrors && !isLimitError(error)) {
        return [];
      }
      throw error;
    }
    if (typeof result === "number") {
      return applySelector(context, { type: "IndexSelector", index: result });
    }
    if (typeof result === "string") {
      return applySelector(context, { type: "IdentifierSelector", name: result, quoted: false, escaped: false });
    }
    return [];
  });
}

function applyParent(contexts: EvalContext[]): EvalContext[] {
  return contexts.flatMap((context) => {
    if (context.parent === undefined || context.parentProperty === undefined) {
      return [];
    }
    return [createParentContext(context)];
  });
}

function applyPropertyName(contexts: EvalContext[]): EvalContext[] {
  return contexts.flatMap((context) => {
    if (context.parentProperty !== undefined) {
      return [
        createSameStepContext(
          context,
          String(context.parentProperty),
          context.parent,
          context.parentProperty,
          "property",
          context.trackPath
        )
      ];
    }
    const value = context.value;
    if (value == null || (typeof value !== "object" && !Array.isArray(value))) {
      return [];
    }
    const keys = Object.keys(value as Record<string, unknown>);
    return keys.map((key) => createChildContext(context, key, key, "property"));
  });
}

function applyTypeSelector(
  segment: TypeSelectorNode,
  contexts: EvalContext[]
): EvalContext[] {
  return contexts.filter((context) => matchesTypeSelector(context.value, segment.name));
}

function expandFilterTargets(context: EvalContext): EvalContext[] {
  const value = context.value;
  if (Array.isArray(value)) {
    return value.map((entry, index) => createChildContext(context, index, entry));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.keys(record).map((key) => createChildContext(context, key, record[key]));
  }
  return [];
}

function validateFunctionUsage(expr: FilterExpression, inComparison: boolean): void {
  switch (expr.type) {
    case "Function": {
      const requiresComparison = functionsRequiringComparison.has(expr.name);
      if ((expr.name === "match" || expr.name === "search") && inComparison) {
        throw new ParseError(`${expr.name}() result cannot be compared`, 0);
      }
      if (requiresComparison && !inComparison) {
        throw new ParseError(`${expr.name}() result must be compared`, 0);
      }
      const argComparisonContext =
        inComparison ||
        expr.name === "length" ||
        expr.name === "count" ||
        expr.name === "match" ||
        expr.name === "search";
      for (const arg of expr.args) {
        validateFunctionUsage(arg, argComparisonContext);
      }
      return;
    }
    case "Binary": {
      const isComparison = comparisonOperators.has(expr.operator);
      validateFunctionUsage(expr.left, inComparison || isComparison);
      validateFunctionUsage(expr.right, inComparison || isComparison);
      return;
    }
    case "Unary":
      validateFunctionUsage(expr.expr, inComparison);
      return;
    default:
      return;
  }
}

function validateBooleanExpression(expr: FilterExpression): void {
  switch (expr.type) {
    case "Literal":
      throw new ParseError("Literal must be compared", 0);
    case "Path":
      return;
    case "Function":
      if (functionsRequiringComparison.has(expr.name)) {
        throw new ParseError(`${expr.name}() result must be compared`, 0);
      }
      return;
    case "Unary":
      return validateBooleanExpression(expr.expr);
    case "Binary":
      if (logicalOperators.has(expr.operator)) {
        validateBooleanExpression(expr.left);
        validateBooleanExpression(expr.right);
        return;
      }
      return;
    default:
      return;
  }
}

/** The parsed expression of a filter, at the filter's own nesting level. */
export function parsedFilter(segment: FilterNode): FilterExpression {
  const cached = filterExpressionCache.get(segment);
  if (cached && "error" in cached) {
    throw cached.error;
  }
  if (cached) {
    return cached;
  }
  try {
    const expr = parseFilterExpression(segment.expression, segment.depth ?? 0);
    filterExpressionCache.set(segment, expr);
    return expr;
  } catch (error) {
    filterExpressionCache.set(segment, { error });
    throw error;
  }
}

/**
 * True when standard RFC 9535 filters run without eval: eval is off (neither 'native'
 * nor 'safe'), preventEval is not set and filterMode is the default JavaScript style.
 */
export function usesStandardFallback(options: EvalOptions): boolean {
  return (
    options.eval !== "native" &&
    options.eval !== "safe" &&
    !options.preventEval &&
    options.filterMode !== "rfc" &&
    options.filterMode !== "xpath"
  );
}

/** Results of standardFilter, so each filter is checked at most once. */
const standardFilterCache = new WeakMap<FilterNode, FilterExpression | null>();

/**
 * The parsed expression of a filter when its text is a standard RFC 9535 filter, or
 * null when it is not. Used to run filters without eval when eval is off: a filter
 * that does not parse (any error, the nesting cap included) or that uses a query
 * outside the standard is left to the old path, which refuses it.
 *
 * The filter parser reads the queries inside a filter with the jsonpath-plus parser,
 * which accepts `@path`, `@parent`, `@property`, `@root` and `$name` as `@.path` and
 * so on. Those names mean something else in JavaScript-style filters, so a query must
 * start with `@` or `$` followed by `.`, `[` or nothing, and contain only standard
 * segments; filters inside it are checked the same way. A filter whose brackets hold a
 * blank other than space, tab, line feed or carriage return (outside strings) is not
 * standard either: the parsers skip any whitespace.
 */
export function standardFilter(segment: FilterNode): FilterExpression | null {
  return segment.nonRfcBlank ? null : standardFilterSyntax(segment);
}

/**
 * standardFilter without the blank rule: the parsed expression when the filter's syntax
 * and queries are standard, whatever blanks separate its tokens. The match()/search()
 * pattern check reads filters with it, so a blank does not change what that check sees.
 */
export function standardFilterSyntax(segment: FilterNode): FilterExpression | null {
  const cached = standardFilterCache.get(segment);
  if (cached !== undefined) {
    return cached;
  }
  let result: FilterExpression | null = null;
  try {
    const expr = parsedFilter(segment);
    result = isStandardExpression(expr) ? expr : null;
  } catch {
    result = null;
  }
  standardFilterCache.set(segment, result);
  return result;
}

/** Longest part of a filter's text quoted in the error of notStandardFilterError. */
const QUOTED_FILTER_LENGTH = 80;

/**
 * The error filterMode 'rfc' throws for a filter that standardFilter refuses: one that
 * does not parse, or that uses a jsonpath-plus extension (`@path`, `@parent`,
 * `@property`, `@parentProperty`, `@root`, `$name`, `^`, `~`, type selectors, backtick
 * names, scripts). It is a syntax error, so ignoreEvalErrors does not hide it. For a
 * filter that does not parse, the parser's reason and position are kept.
 */
export function notStandardFilterError(segment: FilterNode): ParseError {
  const text =
    segment.expression.length > QUOTED_FILTER_LENGTH
      ? `${segment.expression.slice(0, QUOTED_FILTER_LENGTH)}...`
      : segment.expression;
  const message = `Filter ${JSON.stringify(text)} is not RFC 9535 filter syntax, which filterMode 'rfc' requires`;
  try {
    parsedFilter(segment);
  } catch (error) {
    if (error instanceof ParseError) {
      return new ParseError(`${message}: ${error.message.replace(/ \(at \d+\)$/, "")}`, error.index);
    }
    throw error;
  }
  // The filter as a whole is refused; there is no position to give.
  return new ParseError(message, 0, false);
}

function isStandardExpression(expr: FilterExpression): boolean {
  switch (expr.type) {
    case "Path":
      return isStandardQuery(expr.path, expr.ast);
    case "Function":
      return expr.args.every((arg) => isStandardExpression(arg));
    case "Unary":
      return isStandardExpression(expr.expr);
    case "Binary":
      return isStandardExpression(expr.left) && isStandardExpression(expr.right);
    default:
      return true;
  }
}

function isStandardQuery(source: string, ast: PathNode): boolean {
  const next = source[1];
  if (next !== undefined && next !== "." && next !== "[") {
    return false;
  }
  if (ast.type === "UnionPath") {
    // The path parser reads a selector list that holds a filter (`@.b[?@.x, ?@.y]`) as
    // one path per selector, as it does at the top level; such a list is standard when
    // each of those paths is. Unions from grouping or `|` are jsonpath-plus forms.
    return splitsOnlyAtSelectorLists(source) && ast.paths.every((path) => isStandardSegments(path));
  }
  return isStandardSegments(ast);
}

function isStandardSegments(ast: PathRootNode): boolean {
  for (const segment of ast.segments) {
    switch (segment.type) {
      case "Root":
      case "Current":
        continue;
      case "Child":
      case "Recursive":
        if (segment.selector && !isStandardSelector(segment.selector)) {
          return false;
        }
        continue;
      case "Filter":
        // Nesting is bounded: parsedFilter refuses filters past MAX_FILTER_NESTING. Blanks
        // are not checked here: the text of the outermost filter holds this one's.
        if (standardFilterSyntax(segment) === null) {
          return false;
        }
        continue;
      default:
        // Scripts, `^`, `~` and type selectors are jsonpath-plus extensions.
        return false;
    }
  }
  return true;
}

function isStandardSelector(selector: SelectorNode): boolean {
  if (selector.type === "IdentifierSelector") {
    // Backtick names are a jsonpath-plus extension.
    return !selector.escaped;
  }
  return true;
}

const nestingErrors = new WeakSet<ParseError>();

function nestingError(index: number): ParseError {
  const error = new ParseError(`Filter expression nesting is deeper than ${MAX_FILTER_NESTING} levels`, index);
  nestingErrors.add(error);
  return error;
}

/**
 * Parses the filters of a query inside a filter now, so their nesting is checked with
 * it. Other errors in them are left to their evaluation, as before.
 */
function parseFiltersOf(ast: PathNode): void {
  const paths = ast.type === "UnionPath" ? ast.paths : [ast];
  for (const path of paths) {
    for (const segment of path.segments) {
      if (segment.type !== "Filter") {
        continue;
      }
      try {
        parsedFilter(segment);
      } catch (error) {
        if (error instanceof ParseError && nestingErrors.has(error)) {
          throw error;
        }
      }
    }
  }
}

/** `a op b op c ...` as a balanced tree, so its depth grows with log2 of its length. */
function balancedChain(operator: "&&" | "||", operands: FilterExpression[]): FilterExpression {
  let level = operands;
  while (level.length > 1) {
    const next: FilterExpression[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i] as FilterExpression;
      const right = level[i + 1];
      next.push(right === undefined ? left : { type: "Binary", operator, left, right });
    }
    level = next;
  }
  return level[0] as FilterExpression;
}

function isSingularPath(ast: PathNode): boolean {
  if (ast.type === "UnionPath") {
    return false;
  }
  for (const segment of ast.segments) {
    switch (segment.type) {
      case "Root":
      case "Current":
        continue;
      case "Child":
        if (
          segment.selector.type !== "IdentifierSelector" &&
          segment.selector.type !== "IndexSelector"
        ) {
          return false;
        }
        continue;
      default:
        return false;
    }
  }
  return true;
}

class FilterParser {
  source: string;
  index = 0;
  private depth: number;

  constructor(source: string, startDepth = 0) {
    this.source = source;
    this.depth = startDepth;
  }

  private enter(): void {
    this.depth += 1;
    if (this.depth > MAX_FILTER_NESTING) {
      throw nestingError(this.index);
    }
  }

  private leave(): void {
    this.depth -= 1;
  }

  parseExpression(): FilterExpression {
    return this.parseOr();
  }

  parseOr(): FilterExpression {
    const operands = [this.parseAnd()];
    while (true) {
      this.skipWhitespace();
      if (this.match("||")) {
        operands.push(this.parseAnd());
        continue;
      }
      break;
    }
    return balancedChain("||", operands);
  }

  parseAnd(): FilterExpression {
    const operands = [this.parseComparison()];
    while (true) {
      this.skipWhitespace();
      if (this.match("&&")) {
        operands.push(this.parseComparison());
        continue;
      }
      break;
    }
    return balancedChain("&&", operands);
  }

  parseComparison(): FilterExpression {
    let expr = this.parseUnary();
    this.skipWhitespace();
    const op = this.matchOne([
      "==",
      "!=",
      "<=",
      ">=",
      "<",
      ">"
    ]) as Extract<FilterExpression, { type: "Binary" }>["operator"] | null;
    if (!op) {
      return expr;
    }
    const right = this.parseUnary();
    if (expr.type === "Path" && !expr.singular) {
      throw new ParseError("Non-singular query in comparison", this.index);
    }
    if (right.type === "Path" && !right.singular) {
      throw new ParseError("Non-singular query in comparison", this.index);
    }
    return { type: "Binary", operator: op, left: expr, right };
  }

  parseUnary(): FilterExpression {
    this.skipWhitespace();
    if (this.match("!")) {
      this.enter();
      const expr = this.parseUnary();
      this.leave();
      return { type: "Unary", operator: "!", expr };
    }
    return this.parsePrimary();
  }

  parsePrimary(): FilterExpression {
    this.skipWhitespace();
    const char = this.peek();
    if (char === "(") {
      this.enter();
      this.index += 1;
      const expr = this.parseExpression();
      this.leave();
      this.skipWhitespace();
      if (!this.match(")")) {
        throw new ParseError("Unclosed parenthetical expression", this.index);
      }
      return expr;
    }
    if (char === "'" || char === "\"") {
      return { type: "Literal", value: this.readString() };
    }
    if (char === "-" || isDigit(char)) {
      return { type: "Literal", value: this.readNumber() };
    }
    if (this.startsWithKeyword("true")) {
      this.index += 4;
      return { type: "Literal", value: true };
    }
    if (this.startsWithKeyword("false")) {
      this.index += 5;
      return { type: "Literal", value: false };
    }
    if (this.startsWithKeyword("null")) {
      this.index += 4;
      return { type: "Literal", value: null };
    }
    if (char === "@" || char === "$") {
      return this.readPath();
    }
    if (isIdentifierStart(char)) {
      return this.readFunction();
    }
    throw new ParseError("Unexpected token in filter expression", this.index);
  }

  readFunction(): FilterExpression {
    const name = this.readIdentifier();
    if (this.source[this.index]?.trim() === "") {
      throw new ParseError("Unexpected whitespace after function name", this.index);
    }
    if (!this.match("(")) {
      throw new ParseError("Expected '(' after function name", this.index);
    }
    const args: FilterExpression[] = [];
    this.skipWhitespace();
    this.enter();
    if (!this.match(")")) {
      while (true) {
        args.push(this.parseExpression());
        this.skipWhitespace();
        if (this.match(")")) {
          break;
        }
        if (!this.match(",")) {
          throw new ParseError("Expected ',' between function arguments", this.index);
        }
      }
    }
    this.leave();

    if (!["length", "count", "match", "search", "value"].includes(name)) {
      throw new ParseError(`Unknown function: ${name}`, this.index);
    }
    if (name === "count" || name === "value") {
      if (args.length !== 1 || args[0]?.type !== "Path") {
        throw new ParseError(`${name}() requires a single query argument`, this.index);
      }
    }
    if (name === "length") {
      if (args.length !== 1) {
        throw new ParseError("length() requires a single argument", this.index);
      }
      const arg = args[0];
      if (arg?.type === "Path" && !arg.singular) {
        throw new ParseError("length() cannot accept non-singular queries", this.index);
      }
    }
    if (name === "match" || name === "search") {
      if (args.length !== 2) {
        throw new ParseError(`${name}() requires two arguments`, this.index);
      }
    }

    return { type: "Function", name, args };
  }

  readPath(): FilterExpression {
    const start = this.index;
    const scope = this.source[start] === "$" ? "root" : "current";
    const path = this.readPathString();
    filterParseWork.units += path.length;
    const ast = parsePath(path, this.depth + 1);
    parseFiltersOf(ast);
    const singular = isSingularPath(ast);
    return { type: "Path", path, ast, singular, scope };
  }

  readPathString(): string {
    let result = "";
    let depth = 0;
    let inQuote: string | null = null;
    let escaped = false;
    while (this.index < this.source.length) {
      const char = this.source[this.index];
      if (escaped) {
        result += char;
        escaped = false;
        this.index += 1;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        result += char;
        this.index += 1;
        continue;
      }
      if (inQuote) {
        if (char === inQuote) {
          inQuote = null;
        }
        result += char;
        this.index += 1;
        continue;
      }
      if (char === "'" || char === "\"") {
        inQuote = char;
        result += char;
        this.index += 1;
        continue;
      }
      if (char === "[") {
        depth += 1;
        result += char;
        this.index += 1;
        continue;
      }
      if (char === "]") {
        if (depth === 0) {
          break;
        }
        depth -= 1;
        result += char;
        this.index += 1;
        continue;
      }
      if (depth === 0 && char.trim() === "") {
        let lookahead = this.index + 1;
        while (lookahead < this.source.length && this.source[lookahead]?.trim() === "") {
          lookahead += 1;
        }
        const next = this.source[lookahead];
        if (next === "." || next === "[") {
          this.index = lookahead;
          continue;
        }
        break;
      }
      if (depth === 0 && isPathBoundary(char)) {
        break;
      }
      result += char;
      this.index += 1;
    }
    return result.trim();
  }

  readString(): string {
    const quote = this.source[this.index];
    this.index += 1;
    let result = "";
    let escaped = false;
    while (this.index < this.source.length) {
      const char = this.source[this.index];
      if (escaped) {
        result += char;
        escaped = false;
        this.index += 1;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        this.index += 1;
        continue;
      }
      if (char === quote) {
        this.index += 1;
        return result;
      }
      result += char;
      this.index += 1;
    }
    throw new ParseError("Unterminated string literal", this.index);
  }

  readNumber(): number {
    const start = this.index;
    const slice = this.source.slice(start);
    const match = slice.match(/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/);
    if (!match) {
      throw new ParseError("Invalid number literal", start);
    }
    const raw = match[0];
    this.index += raw.length;
    return Number.parseFloat(raw);
  }

  readIdentifier(): string {
    const start = this.index;
    if (!isIdentifierStart(this.source[this.index])) {
      throw new ParseError("Invalid identifier", this.index);
    }
    this.index += 1;
    while (this.index < this.source.length && isIdentifierPart(this.source[this.index])) {
      this.index += 1;
    }
    return this.source.slice(start, this.index);
  }

  startsWithKeyword(keyword: string): boolean {
    if (!this.source.startsWith(keyword, this.index)) {
      return false;
    }
    const next = this.source[this.index + keyword.length];
    if (next && isIdentifierPart(next)) {
      return false;
    }
    return true;
  }

  skipWhitespace(): void {
    while (this.index < this.source.length && this.source[this.index].trim() === "") {
      this.index += 1;
    }
  }

  match(value: string): boolean {
    if (this.source.startsWith(value, this.index)) {
      this.index += value.length;
      return true;
    }
    return false;
  }

  matchOne(values: string[]): string | null {
    for (const value of values) {
      if (this.source.startsWith(value, this.index)) {
        this.index += value.length;
        return value;
      }
    }
    return null;
  }

  peek(): string {
    return this.source[this.index] ?? "";
  }

  isAtEnd(): boolean {
    return this.index >= this.source.length;
  }
}

function isIdentifierStart(char: string): boolean {
  return /[A-Za-z_]/.test(char);
}

function isIdentifierPart(char: string): boolean {
  return /[A-Za-z0-9_]/.test(char);
}

function isDigit(char: string): boolean {
  return /[0-9]/.test(char);
}

function isPathBoundary(char: string): boolean {
  return (
    char.trim() === "" ||
    char === "," ||
    char === ")" ||
    char === "&" ||
    char === "|" ||
    char === "=" ||
    char === "!" ||
    char === "<" ||
    char === ">"
  );
}
