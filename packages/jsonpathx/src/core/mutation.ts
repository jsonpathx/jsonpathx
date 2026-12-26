import { evaluateContexts } from "../evaluator/index.js";
import type { QueryOptions } from "../evaluator/index.js";
import { contextPath, type PathKey } from "../evaluator/context.js";
import { buildPayload } from "../results/payload.js";
import { toPathString } from "../results/path.js";
import { parsePath } from "../parser/index.js";
import type { PathNode, SelectorNode } from "../ast/index.js";

export type MutationOptions = QueryOptions & {
  immutable?: boolean;
  createPath?: boolean;
};

export type MutationResult = {
  data: unknown;
  modified: number;
  paths: string[];
};

function deepClone<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => deepClone(item)) as T;
  }
  if (value instanceof Date) {
    return new Date(value) as T;
  }
  if (value instanceof RegExp) {
    return new RegExp(value.source, value.flags) as T;
  }
  const cloned: Record<string, unknown> = {};
  for (const key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) {
      // defineProperty keeps a "__proto__" key as data instead of replacing the prototype.
      defineOwn(cloned, key, deepClone((value as Record<string, unknown>)[key]));
    }
  }
  return cloned as T;
}

const prototypeKeys = new Set(["__proto__", "constructor", "prototype"]);

/** Throws when a mutation path segment could reach an object's prototype. */
function assertSafeSegment(segment: string | number): void {
  if (typeof segment === "string" && prototypeKeys.has(segment)) {
    throw new Error(`Mutation refused: path segment "${segment}" is a prototype key`);
  }
}

function assertSafeSelector(selector: SelectorNode | undefined): void {
  if (!selector) {
    return;
  }
  if (selector.type === "IdentifierSelector") {
    assertSafeSegment(selector.name);
  } else if (selector.type === "UnionSelector") {
    for (const item of selector.items) {
      assertSafeSelector(item);
    }
  }
}

/** Refuses a mutation path that names a prototype key in any of its selectors. */
function assertSafePath(path: string): void {
  let ast: PathNode;
  try {
    ast = parsePath(path);
  } catch {
    // Invalid paths are reported by the query itself.
    return;
  }
  const paths = ast.type === "UnionPath" ? ast.paths : [ast];
  for (const entry of paths) {
    for (const segment of entry.segments) {
      if (segment.type === "Child" || segment.type === "Recursive") {
        assertSafeSelector(segment.selector);
      }
    }
  }
}

function defineOwn(target: any, key: string | number, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

function hasOwnKey(target: any, key: string | number): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** Writes an own property; never goes through an inherited setter. */
function writeOwn(target: any, key: string | number, value: unknown): void {
  if (Array.isArray(target) || hasOwnKey(target, key)) {
    target[key] = value;
    return;
  }
  defineOwn(target, key, value);
}

/**
 * Key array of a singular path (only member names and non-negative indexes), used
 * by `createPath`. Any other path gives null, so nothing is created.
 */
function singularPathKeys(path: string): PathKey[] | null {
  let ast: PathNode;
  try {
    ast = parsePath(path);
  } catch {
    return null;
  }
  if (ast.type === "UnionPath") {
    return null;
  }
  const keys: PathKey[] = [];
  for (const segment of ast.segments) {
    if (segment.type === "Root") {
      continue;
    }
    if (segment.type !== "Child") {
      return null;
    }
    const selector = segment.selector;
    if (selector.type === "IdentifierSelector") {
      keys.push(selector.name);
    } else if (selector.type === "IndexSelector" && selector.index >= 0) {
      keys.push(selector.index);
    } else {
      return null;
    }
  }
  return keys.length > 0 ? keys : null;
}

function navigateToPath(
  data: any,
  segments: Array<string | number>,
  createPath: boolean
): { parent: any; key: string | number } | null {
  for (const segment of segments) {
    assertSafeSegment(segment);
  }

  let current = data;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i];
    if (segment === undefined || current === null || typeof current !== "object") {
      return null;
    }
    const existing = hasOwnKey(current, segment) ? current[segment] : undefined;
    if (existing === undefined || existing === null) {
      if (createPath) {
        const nextSegment = segments[i + 1];
        const isNextArray = typeof nextSegment === "number";
        writeOwn(current, segment, isNextArray ? [] : {});
      } else {
        return null;
      }
    }
    current = current[segment];
  }

  if (current === null || typeof current !== "object") {
    return null;
  }

  const lastKey = segments[segments.length - 1];
  if (lastKey === undefined) {
    return null;
  }

  return { parent: current, key: lastKey };
}

type Target = {
  /** Keys from the root to the selected node, as the evaluator walked them. */
  keys: PathKey[];
  /** The normalized path, for reporting only. */
  path: string;
  value: unknown;
};

/** Runs the query and returns each selected node with its key array. */
function resolveTargets(data: unknown, path: string, options: MutationOptions): Target[] {
  const contexts = evaluateContexts(path, data, options);
  return contexts.map((context) => {
    const keys = contextPath(context);
    const target: Target = { keys, path: toPathString(keys), value: context.value };
    if (options.callback) {
      const value = options.callback(context.value, context.payloadType ?? "value", buildPayload(context));
      if (value !== undefined) {
        target.value = value;
      }
    }
    return target;
  });
}

/** Orders key arrays so that later array indexes and deeper nodes come first. */
function compareKeysDescending(a: PathKey[], b: PathKey[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = a[i] as PathKey;
    const right = b[i] as PathKey;
    if (left === right) {
      continue;
    }
    if (typeof left === "number" && typeof right === "number") {
      return right - left;
    }
    return String(right) < String(left) ? -1 : 1;
  }
  return b.length - a.length;
}

type Location = { parent: any; key: string | number };

/**
 * Applies a change to every target, innermost node and highest array index first,
 * so that changing one selected node never moves or replaces another selected node
 * that is still to be changed (for example a selected node inside a selected array).
 * Returns the paths of the targets that were changed, in query order.
 */
function applyInnermostFirst(
  workingData: unknown,
  targets: Target[],
  apply: (location: Location, target: Target) => boolean
): string[] {
  const order = targets.map((_, index) => index);
  order.sort((a, b) => compareKeysDescending(targets[a]!.keys, targets[b]!.keys) || a - b);
  const applied: boolean[] = new Array(targets.length).fill(false);
  for (const index of order) {
    const target = targets[index]!;
    const location = navigateToPath(workingData as any, target.keys, false);
    if (location) {
      applied[index] = apply(location, target);
    }
  }
  return targets.filter((_, index) => applied[index]).map((target) => target.path);
}

/** createPath: builds a singular path that matched nothing and writes the value. */
function createAt(workingData: unknown, path: string, value: unknown): boolean {
  const keys = singularPathKeys(path);
  const location = keys ? navigateToPath(workingData as any, keys, true) : null;
  if (!location) {
    return false;
  }
  writeOwn(location.parent, location.key, value);
  return true;
}

export async function set(
  data: unknown,
  path: string,
  value: unknown,
  options: MutationOptions = {}
): Promise<MutationResult> {
  assertSafePath(path);
  const immutable = options.immutable !== false;
  const workingData = immutable ? deepClone(data) : data;

  const targets = resolveTargets(workingData, path, options);

  if (targets.length === 0 && options.createPath) {
    const created = createAt(workingData, path, value);
    return { data: workingData, modified: created ? 1 : 0, paths: created ? [path] : [] };
  }
  const modifiedPaths = applyInnermostFirst(workingData, targets, (location) => {
    writeOwn(location.parent, location.key, value);
    return true;
  });

  return { data: workingData, modified: modifiedPaths.length, paths: modifiedPaths };
}

export async function update(
  data: unknown,
  path: string,
  updater: (value: unknown) => unknown,
  options: MutationOptions = {}
): Promise<MutationResult> {
  assertSafePath(path);
  const immutable = options.immutable !== false;
  const workingData = immutable ? deepClone(data) : data;
  // Resolved on the working copy: in immutable mode the updater never receives a
  // reference into the caller's input.
  const targets = resolveTargets(workingData, path, options);

  if (targets.length === 0) {
    if (options.createPath) {
      // As before: the path is created with an undefined value and nothing is reported.
      createAt(workingData, path, undefined);
    }
    return { data: workingData, modified: 0, paths: [] };
  }
  // Innermost first: an updater sees a selected node's selected descendants already updated.
  const modifiedPaths = applyInnermostFirst(workingData, targets, (location, target) => {
    writeOwn(location.parent, location.key, updater(target.value));
    return true;
  });

  return { data: workingData, modified: modifiedPaths.length, paths: modifiedPaths };
}

export async function deleteAtPath(
  data: unknown,
  path: string,
  options: MutationOptions = {}
): Promise<MutationResult> {
  assertSafePath(path);
  const targets = resolveTargets(data, path, options);
  const immutable = options.immutable !== false;
  const workingData = immutable ? deepClone(data) : data;

  // One removal per selected node, even when the query selects it twice.
  const unique = new Map<string, Target>();
  for (const target of targets) {
    if (!unique.has(target.path)) {
      unique.set(target.path, target);
    }
  }
  // Remove later indexes and deeper nodes first, so earlier removals never shift
  // the position of a node that is still to be removed.
  const ordered = [...unique.values()].sort((a, b) => compareKeysDescending(a.keys, b.keys));
  const removed = new Set<string>();
  for (const target of ordered) {
    const location = navigateToPath(workingData as any, target.keys, false);
    if (!location || !hasOwnKey(location.parent, location.key)) {
      continue;
    }
    if (Array.isArray(location.parent)) {
      location.parent.splice(location.key as number, 1);
    } else {
      delete location.parent[location.key];
    }
    removed.add(target.path);
  }
  const modifiedPaths = [...unique.keys()].filter((entry) => removed.has(entry));

  return { data: workingData, modified: modifiedPaths.length, paths: modifiedPaths };
}

export async function push(
  data: unknown,
  path: string,
  value: unknown,
  options: MutationOptions = {}
): Promise<MutationResult> {
  return insert(data, path, value, { ...options, position: "end" });
}

export async function unshift(
  data: unknown,
  path: string,
  value: unknown,
  options: MutationOptions = {}
): Promise<MutationResult> {
  return insert(data, path, value, { ...options, position: "start" });
}

export async function insert(
  data: unknown,
  path: string,
  value: unknown,
  options: MutationOptions & { position?: "start" | "end" } = {}
): Promise<MutationResult> {
  assertSafePath(path);
  const immutable = options.immutable !== false;
  const workingData = immutable ? deepClone(data) : data;
  const targets = resolveTargets(workingData, path, options);
  const modifiedPaths = applyInnermostFirst(workingData, targets, (location) => {
    const array = hasOwnKey(location.parent, location.key) ? location.parent[location.key] : undefined;
    if (!Array.isArray(array)) {
      return false;
    }
    if (options.position === "start") {
      array.unshift(value);
    } else {
      array.push(value);
    }
    return true;
  });

  return { data: workingData, modified: modifiedPaths.length, paths: modifiedPaths };
}

export async function merge(
  data: unknown,
  path: string,
  value: Record<string, unknown>,
  options: MutationOptions = {}
): Promise<MutationResult> {
  return update(
    data,
    path,
    (current) => ({ ...(current as Record<string, unknown>), ...value }),
    options
  );
}

export async function increment(
  data: unknown,
  path: string,
  amount = 1,
  options: MutationOptions = {}
): Promise<MutationResult> {
  return update(
    data,
    path,
    (current) => (typeof current === "number" ? current + amount : current),
    options
  );
}

export async function decrement(
  data: unknown,
  path: string,
  amount = 1,
  options: MutationOptions = {}
): Promise<MutationResult> {
  return update(
    data,
    path,
    (current) => (typeof current === "number" ? current - amount : current),
    options
  );
}

export async function toggle(
  data: unknown,
  path: string,
  options: MutationOptions = {}
): Promise<MutationResult> {
  return update(
    data,
    path,
    (current) => (typeof current === "boolean" ? !current : current),
    options
  );
}
