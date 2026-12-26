/** Default for the `maxDepth` option: levels `..` may walk below the node it starts from. */
export const DEFAULT_MAX_DEPTH = 1000;

/** Thrown when a query reaches a resource limit such as `maxDepth`. */
export class JSONPathLimitError extends Error {
  /** The option that set the limit. */
  readonly option: "maxDepth";
  /** The limit that was reached. */
  readonly limit: number;

  constructor(option: "maxDepth", limit: number, message: string) {
    super(message);
    this.name = "JSONPathLimitError";
    this.option = option;
    this.limit = limit;
  }
}

/** Checks the `maxDepth` option and returns the limit to use. */
export function resolveMaxDepth(value: unknown): number {
  if (value === undefined) {
    return DEFAULT_MAX_DEPTH;
  }
  if (value === Infinity || (typeof value === "number" && Number.isInteger(value) && value >= 1)) {
    return value as number;
  }
  throw new TypeError(`maxDepth must be a positive integer or Infinity (got ${String(value)})`);
}

/** True for errors that `ignoreEvalErrors` must not hide. */
export function isLimitError(error: unknown): boolean {
  return error instanceof JSONPathLimitError;
}
