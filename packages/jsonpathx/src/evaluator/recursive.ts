import type { EvalContext } from "./context.js";
import { createChildContext } from "./context.js";
import { JSONPathLimitError, resolveMaxDepth } from "./limits.js";

export type DescentOptions = { maxDepth?: number };

export function collectDescendants(context: EvalContext, options?: DescentOptions): EvalContext[] {
  const results: EvalContext[] = [];
  forEachDescendant(
    context,
    (descendant) => {
      results.push(descendant);
    },
    options
  );
  return results;
}

type Frame = {
  context: EvalContext;
  container: unknown;
  /** Member names of an object; null for an array. */
  keys: string[] | null;
  length: number;
  index: number;
};

/** Ancestor chains up to this length are scanned; longer ones are mirrored in a set. */
const SCAN_LIMIT = 32;

/**
 * Visits `context` and every node below it in document order (the `..` segment), with
 * an explicit stack instead of recursion.
 *
 * - Depth: a node more than `maxDepth` levels below `context` throws a
 *   JSONPathLimitError instead of exhausting the stack or the heap.
 * - Cycles (possible in live objects, never in parsed JSON): a value that is one of its
 *   own ancestors is not visited or walked again at that position; it stays a member of
 *   its parent, so a child selector after `..` still lists it. Only the current ancestor
 *   chain is checked, so a value shared by several parents is walked under each of them,
 *   as a tree copy of the document would be.
 */
export function forEachDescendant(
  context: EvalContext,
  visitor: (context: EvalContext) => void,
  options?: DescentOptions
): void {
  const maxDepth = resolveMaxDepth(options?.maxDepth);
  // frames[0..top-1]: the open containers from the starting node down, which are the
  // ancestor chain of the members being walked. Frame objects above `top` are reused.
  const frames: Frame[] = [];
  let top = 0;
  let inChain: Set<unknown> | null = null;
  let node: EvalContext = context;
  while (true) {
    // One call site, so the visitor can be inlined.
    visitor(node);
    const value = node.value;
    if (value !== null && typeof value === "object") {
      const keys = Array.isArray(value) ? null : Object.keys(value);
      const length = keys === null ? (value as unknown[]).length : keys.length;
      if (length > 0) {
        if (top + 1 > maxDepth) {
          throw limitError(maxDepth);
        }
        const frame = frames[top];
        if (frame === undefined) {
          frames.push({ context: node, container: value, keys, length, index: 0 });
        } else {
          frame.context = node;
          frame.container = value;
          frame.keys = keys;
          frame.length = length;
          frame.index = 0;
        }
        top += 1;
        if (inChain !== null) {
          inChain.add(value);
        } else if (top > SCAN_LIMIT) {
          inChain = new Set();
          for (let i = 0; i < top; i += 1) {
            inChain.add((frames[i] as Frame).container);
          }
        }
      }
    }
    // Find the next member to visit, closing finished frames.
    let next: EvalContext | null = null;
    while (top > 0) {
      const frame = frames[top - 1] as Frame;
      const index = frame.index;
      if (index >= frame.length) {
        top -= 1;
        if (inChain !== null) {
          inChain.delete(frame.container);
          if (top <= SCAN_LIMIT) {
            inChain = null;
          }
        }
        continue;
      }
      frame.index = index + 1;
      const keys = frame.keys;
      let key: string | number;
      let member: unknown;
      if (keys === null) {
        key = index;
        member = (frame.container as unknown[])[index];
      } else {
        key = keys[index] as string;
        member = (frame.container as Record<string, unknown>)[key];
      }
      if (
        member !== null &&
        typeof member === "object" &&
        (inChain !== null ? inChain.has(member) : scanFrames(frames, top, member))
      ) {
        // A cycle: the value is one of its own ancestors. It stays a member of its
        // parent (a child selector lists it) but is not visited or walked again.
        continue;
      }
      next = createChildContext(frame.context, key, member);
      break;
    }
    if (next === null) {
      return;
    }
    node = next;
  }
}

function scanFrames(frames: Frame[], top: number, value: unknown): boolean {
  for (let i = top - 1; i >= 0; i -= 1) {
    if ((frames[i] as Frame).container === value) {
      return true;
    }
  }
  return false;
}

function limitError(maxDepth: number): JSONPathLimitError {
  return new JSONPathLimitError(
    "maxDepth",
    maxDepth,
    `Recursive descent went deeper than ${maxDepth} levels (the maxDepth option)`
  );
}
