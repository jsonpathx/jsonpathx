import { contextPath, type EvalContext } from "../evaluator/context.js";
import { evaluateSafeExpression } from "./safe.js";
import { BoundedCache, QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS } from "../core/bounded-cache.js";

export type EvalMode = false | "native" | "safe";

export type EvalPolicy = {
  eval?: EvalMode;
  preventEval?: boolean;
  sandbox?: Record<string, unknown>;
  ignoreEvalErrors?: boolean;
};

/**
 * Thrown for a filter or script that needs evaluation while eval is off. Standard RFC
 * 9535 filters do not reach it in the default filter mode: they run without eval.
 */
export const EVAL_DISABLED_MESSAGE =
  "Evaluation is disabled (eval: false): this expression is not a standard RFC 9535 filter. " +
  "Set eval to 'safe' (or 'native' for trusted paths only) to run it, or write it as a " +
  "standard filter, which runs without eval; filterMode 'rfc' takes only standard filters.";

type NativeFunction = { fn: Function; usesPath: boolean };

const evalCache = new BoundedCache<NativeFunction>("native expression", QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS);
const normalizeCache = new BoundedCache<string>("normalized expression", QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS);

export function normalizeEvalExpression(expression: string): string {
  return normalizeExpression(expression);
}

export function evaluateExpression(
  expression: string,
  context: EvalContext,
  root: unknown,
  policy: EvalPolicy
): unknown {
  if (policy.preventEval) {
    throw new Error("Evaluation is disabled (preventEval)");
  }
  if (policy.eval !== "native" && policy.eval !== "safe") {
    throw new Error(EVAL_DISABLED_MESSAGE);
  }
  if (policy.eval === "safe") {
    // Interpreted with a restricted grammar; never compiled to JavaScript.
    return evaluateSafeExpression(expression, context, root, policy.sandbox ?? {});
  }
  // eval: 'native' runs the expression as JavaScript. It is not sandboxed and must only
  // be used with trusted paths.
  const cachedNormalized = normalizeCache.get(expression);
  const normalized = cachedNormalized ?? normalizeExpression(expression);
  if (!cachedNormalized) {
    normalizeCache.set(expression, normalized);
  }
  const sandbox = policy.sandbox ?? {};
  const sandboxKeys = Object.keys(sandbox);
  const cacheKey = `${policy.eval}|${normalized}|${sandboxKeys.join(",")}`;
  let entry = evalCache.get(cacheKey);
  if (!entry) {
    const argNames = [
      "value",
      "parent",
      "property",
      "parentProperty",
      "root",
      "path",
      ...sandboxKeys
    ];
    const created = new Function(
      ...argNames,
      `"use strict"; return (${normalized});`
    );
    // The key array is built only for expressions that can read it.
    entry = { fn: created, usesPath: /\bpath\b/.test(normalized) };
    evalCache.set(cacheKey, entry);
  }
  const fn = entry.fn;
  const path = entry.usesPath ? contextPath(context) : undefined;
  if (sandboxKeys.length === 0) {
    return fn(
      context.value,
      context.parent,
      context.parentProperty,
      context.parentProperty,
      root,
      path
    );
  }
  const argValues = new Array(sandboxKeys.length + 6);
  argValues[0] = context.value;
  argValues[1] = context.parent;
  argValues[2] = context.parentProperty;
  argValues[3] = context.parentProperty;
  argValues[4] = root;
  argValues[5] = path;
  for (let i = 0; i < sandboxKeys.length; i += 1) {
    argValues[i + 6] = sandbox[sandboxKeys[i] as string];
  }
  return fn(...argValues);
}

function normalizeExpression(expression: string) {
  return expression
    .replace(/@root/g, "root")
    .replace(/@parentProperty/g, "parentProperty")
    .replace(/@parent/g, "parent")
    .replace(/@property/g, "property")
    .replace(/@path/g, "path")
    .replace(/@(?=\.|\[)/g, "value")
    .replace(/@$/g, "value");
}
