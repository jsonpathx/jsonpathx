/** Default for the `maxDepth` option: levels `..` may walk below the node it starts from. */
export const DEFAULT_MAX_DEPTH = 1000;

/**
 * Default for the `maxWork` option: nodes that queries inside filters may visit in one
 * query call. The slowest known query that reaches it stops in under half a second on
 * a current laptop (the goal is under two seconds, also under load).
 */
export const DEFAULT_MAX_WORK = 8_000_000;

export type LimitOption = "maxDepth" | "maxWork";

/** Thrown when a query reaches a resource limit such as `maxDepth` or `maxWork`. */
export class JSONPathLimitError extends Error {
  /** The option that set the limit. */
  readonly option: LimitOption;
  /** The limit that was reached. */
  readonly limit: number;

  constructor(option: LimitOption, limit: number, message: string) {
    super(message);
    this.name = "JSONPathLimitError";
    this.option = option;
    this.limit = limit;
  }
}

/** Checks the `maxDepth` option and returns the limit to use. */
export function resolveMaxDepth(value: unknown): number {
  return resolveLimit("maxDepth", value, DEFAULT_MAX_DEPTH);
}

/** Checks the `maxWork` option and returns the limit to use. */
export function resolveMaxWork(value: unknown): number {
  return resolveLimit("maxWork", value, DEFAULT_MAX_WORK);
}

function resolveLimit(option: LimitOption, value: unknown, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (value === Infinity || (typeof value === "number" && Number.isInteger(value) && value >= 1)) {
    return value as number;
  }
  throw new TypeError(`${option} must be a positive integer or Infinity (got ${String(value)})`);
}

/** True for errors that `ignoreEvalErrors` must not hide. */
export function isLimitError(error: unknown): boolean {
  return error instanceof JSONPathLimitError;
}

// --- Work budget ----------------------------------------------------------------------
//
// One budget per top-level query call (withWorkBudget). Queries inside filter
// expressions and function arguments charge every node they visit (chargeWork); plain
// selectors of the query itself are not charged. Filter steps whose cost grows with a
// value's size charge it too: deep comparison (one unit per member compared), length()
// of an object (its members), long strings (chargeChars) and match()/search(). Outside a query call nothing is
// counted. A query started while another runs (for example from a sandbox function)
// gets its own budget, and the outer one is restored afterwards.

let workLimit = Infinity;
let workLeft = Infinity;

/** Runs `evaluate(input)` with a fresh work budget of `maxWork` units. */
export function withWorkBudget<A, T>(maxWork: number, evaluate: (input: A) => T, input: A): T {
  const savedLimit = workLimit;
  const savedLeft = workLeft;
  workLimit = maxWork;
  workLeft = maxWork;
  try {
    return evaluate(input);
  } finally {
    workLimit = savedLimit;
    workLeft = savedLeft;
  }
}

/**
 * Characters that count as one unit of work for steps whose cost grows with the length
 * of a string (comparing, searching, converting). Shorter strings are free.
 */
export const CHARS_PER_WORK_UNIT = 64;

/**
 * Work units for each node a query inside a filter produces (its start node, the nodes
 * its selectors pick and the nodes `..` walks). Produced nodes are held until the next
 * step, so this also bounds memory: at the default at most DEFAULT_MAX_WORK / NODE_WORK
 * nodes (4 million, well within a 512 MB heap).
 */
export const NODE_WORK = 2;

/**
 * Work units for one member of an object counted by length(), or one pair of members
 * compared by ==: measured at about twice the cost of a node visit.
 */
export const MEMBER_WORK = 2;

/** Charges a step that reads `length` characters (free below CHARS_PER_WORK_UNIT). */
export function chargeChars(length: number): void {
  if (length >= CHARS_PER_WORK_UNIT) {
    chargeWork(Math.floor(length / CHARS_PER_WORK_UNIT));
  }
}

/** Charges `units` visited nodes to the current budget; throws once it is spent. */
export function chargeWork(units: number): void {
  workLeft -= units;
  if (workLeft < 0) {
    throw workLimitError(workLimit);
  }
}

function workLimitError(maxWork: number): JSONPathLimitError {
  return new JSONPathLimitError(
    "maxWork",
    maxWork,
    `Filters did more than ${maxWork} units of work: nodes visited by queries inside them and size-dependent steps (the maxWork option)`
  );
}
