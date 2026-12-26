import { formatPathSegment, formatPointerSegment } from "../results/path.js";

export type PathKey = string | number;

/**
 * One step of a node's location: the key from its parent, and the parent's step. Children
 * share their parent's steps, so a node costs one step however deep it is. The key array
 * (contextPath) and the path and pointer strings (stepPathString, stepPointer) are built
 * only when asked for. The strings are kept on the step, so a child's string is its
 * parent's string plus one segment.
 */
export type PathStep = {
  readonly parent: PathStep | null;
  readonly key: PathKey;
  readonly length: number;
  pathString?: string;
  pointer?: string;
};

/** Work counter for path building (steps visited), used by tests to check it stays linear. */
export const pathWork = { steps: 0 };

export type EvalContext = {
  value: unknown;
  /** Location of the node; null for the query root or when paths are not tracked. */
  step: PathStep | null;
  parent?: unknown;
  parentProperty?: PathKey;
  payloadType?: "value" | "property";
  parentChain?: { property: string | number; parent: unknown }[];
  trackPath?: boolean;
};

/** Keys from the root to the node (a new array on each call). */
export function contextPath(context: EvalContext): PathKey[] {
  return stepKeys(context.step);
}

export function stepKeys(step: PathStep | null): PathKey[] {
  if (step === null) {
    return [];
  }
  const keys = new Array<PathKey>(step.length);
  for (let current: PathStep | null = step; current !== null; current = current.parent) {
    keys[current.length - 1] = current.key;
    pathWork.steps += 1;
  }
  return keys;
}

/** Normalized path string of a node, built from its parent's string. */
export function stepPathString(step: PathStep | null): string {
  if (step === null) {
    return "$";
  }
  if (step.pathString !== undefined) {
    return step.pathString;
  }
  // Fill the strings from the nearest step that has one, without recursion.
  const pending: PathStep[] = [];
  let current: PathStep | null = step;
  while (current !== null && current.pathString === undefined) {
    pending.push(current);
    current = current.parent;
  }
  let prefix = current === null ? "$" : (current.pathString as string);
  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const entry = pending[i] as PathStep;
    prefix += formatPathSegment(entry.key);
    entry.pathString = prefix;
    pathWork.steps += 1;
  }
  return prefix;
}

/** JSON Pointer of a node, built from its parent's pointer. */
export function stepPointer(step: PathStep | null): string {
  if (step === null) {
    return "";
  }
  if (step.pointer !== undefined) {
    return step.pointer;
  }
  const pending: PathStep[] = [];
  let current: PathStep | null = step;
  while (current !== null && current.pointer === undefined) {
    pending.push(current);
    current = current.parent;
  }
  let prefix = current === null ? "" : (current.pointer as string);
  for (let i = pending.length - 1; i >= 0; i -= 1) {
    const entry = pending[i] as PathStep;
    prefix += formatPointerSegment(entry.key);
    entry.pointer = prefix;
    pathWork.steps += 1;
  }
  return prefix;
}

export function childStep(parent: PathStep | null, key: PathKey): PathStep {
  return { parent, key, length: parent === null ? 1 : parent.length + 1 };
}

export function createRootContext(
  value: unknown,
  parent?: unknown,
  parentProperty?: PathKey,
  trackPath = true
): EvalContext {
  return { value, step: null, parent, parentProperty, payloadType: "value", trackPath };
}

export function createChildContext(
  parentContext: EvalContext,
  key: PathKey,
  value: unknown,
  payloadType: "value" | "property" = "value"
): EvalContext {
  return {
    value,
    step: parentContext.trackPath === false ? parentContext.step : childStep(parentContext.step, key),
    parent: parentContext.value,
    parentProperty: key,
    payloadType,
    trackPath: parentContext.trackPath
  };
}

/** A context for `value` at the same location as `context`. */
export function createSameStepContext(
  context: EvalContext,
  value: unknown,
  parent: unknown,
  parentProperty: PathKey | undefined,
  payloadType: "value" | "property",
  trackPath: boolean | undefined
): EvalContext {
  return { value, step: context.step, parent, parentProperty, payloadType, trackPath };
}

/** A context for the parent of `context` (the `^` operator). */
export function createParentContext(context: EvalContext): EvalContext {
  const step = context.step;
  return {
    value: context.parent,
    step: step === null ? null : step.parent,
    parent: undefined,
    parentProperty: undefined,
    payloadType: "value",
    trackPath: context.trackPath
  };
}
