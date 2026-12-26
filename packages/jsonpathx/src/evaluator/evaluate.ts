import type { PathKey } from "./context.js";
import type { EvalPolicy } from "../eval/index.js";

// Options shared by the evaluator (compiled.ts) and the RFC filter evaluator (filter/rfc.ts).
export type EvalOptions = EvalPolicy & {
  parent?: unknown;
  parentProperty?: PathKey;
  filterMode?: "jsonpath" | "xpath" | "rfc";
  /**
   * How many levels recursive descent (`..`) may walk below the node it starts from.
   * Deeper nodes throw a JSONPathLimitError. A positive integer or Infinity; default 1000.
   */
  maxDepth?: number;
  /**
   * How many units of work filters may do in one query call, counted over all of them:
   * each node a query inside a filter expression or function argument produces counts two
   * units, and comparisons and functions count by the size of the values. More throw a
   * JSONPathLimitError. Selectors of the query itself are not counted. A positive integer
   * or Infinity; default 8,000,000 (at most about four million nodes).
   */
  maxWork?: number;
};
