/**
 * I-Regexp (RFC 9485) support for the `match()` and `search()` functions.
 *
 * A pattern is accepted only if it is valid I-Regexp. It is compiled to a
 * nondeterministic finite automaton and run by a simulation that keeps the set of
 * active states, so the time to test a string is proportional to the string length
 * times the number of states. The JavaScript regular expression engine is not used.
 *
 * Limits: a pattern may be at most MAX_IREGEXP_PATTERN_LENGTH code points long, nest
 * groups at most MAX_IREGEXP_NESTING deep and compile to at most MAX_IREGEXP_STATES
 * states (counted repetitions such as `a{50}` are expanded), and the tested string may
 * be at most MAX_IREGEXP_INPUT UTF-16 code units long. A refused pattern or an over-long
 * string makes the function return false.
 *
 * By default the pattern must be a string literal in the query (see
 * assertLiteralRegexPatterns in evaluator/regex-policy.ts).
 */

import { BoundedCache } from "../core/bounded-cache.js";
import { chargeChars, chargeWork } from "../evaluator/limits.js";

export const MAX_IREGEXP_INPUT = 65536;
export const MAX_IREGEXP_STATES = 256;
export const MAX_IREGEXP_PATTERN_LENGTH = 4096; // code points
export const MAX_IREGEXP_NESTING = 64; // group depth

const MAX_CACHE_ENTRIES = 1000;
const MAX_CACHE_PATTERN_UNITS = 1 << 20; // total UTF-16 code units of cached patterns

class IRegexpError extends Error {}

// ---------------------------------------------------------------------------
// Character predicates

// A category set is a bit mask over the 30 two-letter Unicode general categories;
// every code point belongs to exactly one of them. \p{L} is the mask of Lu|Ll|Lt|Lm|Lo,
// \P{L} its complement, and a class's categories are folded into one mask.
const generalCategories = [
  "Lu", "Ll", "Lt", "Lm", "Lo", "Mn", "Mc", "Me", "Nd", "Nl", "No", "Pc", "Pd", "Ps", "Pe",
  "Pi", "Pf", "Po", "Sm", "Sc", "Sk", "So", "Zs", "Zl", "Zp", "Cc", "Cf", "Cs", "Co", "Cn"
];
const ALL_CATEGORIES = 2 ** generalCategories.length - 1;
const categoryPattern = /^(?:L[lmotu]?|M[cen]?|N[dlo]?|P[c-fios]?|Z[lps]?|S[ckmo]?|C[cfno]?)$/;
const categoryExpression = new RegExp(`^(?:${generalCategories.map((name) => `(\\p{${name}})`).join("|")})$`, "u");

function categoryMask(name: string): number {
  let mask = 0;
  generalCategories.forEach((category, index) => {
    if (category === name || (name.length === 1 && category[0] === name)) {
      mask += 2 ** index;
    }
  });
  return mask;
}

const categoryCache = new Map<number, number>();
const MAX_CATEGORY_CACHE = 65536;

/** The bit of the code point's general category (one of 30). */
function categoryBit(codePoint: number): number {
  let bit = categoryCache.get(codePoint);
  if (bit === undefined) {
    const groups = categoryExpression.exec(String.fromCodePoint(codePoint));
    let index = generalCategories.length - 1; // Cn when nothing else matches
    if (groups) {
      for (let i = 1; i < groups.length; i += 1) {
        if (groups[i] !== undefined) {
          index = i - 1;
          break;
        }
      }
    }
    bit = 2 ** index;
    if (categoryCache.size >= MAX_CATEGORY_CACHE) {
      categoryCache.clear();
    }
    categoryCache.set(codePoint, bit);
  }
  return bit;
}

type Predicate = {
  negated: boolean;
  ranges: Int32Array; // sorted, merged, inclusive [low, high] pairs
  categories: number; // category mask, 0 when the predicate has no categories
  ascii: Uint8Array; // precomputed result for code points below 128
  // Result for the character being read: states created from the same class share one
  // predicate, so a step tests each distinct predicate once.
  step: number;
  stepResult: boolean;
};

let stepCounter = 0;

function inRanges(ranges: Int32Array, codePoint: number): boolean {
  let low = 0;
  let high = (ranges.length >> 1) - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (codePoint < (ranges[middle * 2] as number)) {
      high = middle - 1;
    } else if (codePoint > (ranges[middle * 2 + 1] as number)) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

// `categoryOf` is the category bit of the code point, computed once per character.
function testPredicate(predicate: Predicate, codePoint: number, categoryOf: number): boolean {
  const hit = inRanges(predicate.ranges, codePoint) || (predicate.categories & categoryOf) !== 0;
  return hit !== predicate.negated;
}

function mergeRanges(pairs: number[]): Int32Array {
  const items: [number, number][] = [];
  for (let i = 0; i < pairs.length; i += 2) {
    items.push([pairs[i] as number, pairs[i + 1] as number]);
  }
  items.sort((x, y) => x[0] - y[0]);
  const merged: number[] = [];
  for (const [low, high] of items) {
    const last = merged.length - 1;
    if (last > 0 && low <= (merged[last] as number) + 1) {
      merged[last] = Math.max(merged[last] as number, high);
    } else {
      merged.push(low, high);
    }
  }
  return Int32Array.from(merged);
}

function makePredicate(negated: boolean, ranges: number[], categories: number): Predicate {
  const predicate: Predicate = {
    negated,
    ranges: mergeRanges(ranges),
    categories,
    ascii: new Uint8Array(128),
    step: -1,
    stepResult: false
  };
  for (let codePoint = 0; codePoint < 128; codePoint += 1) {
    predicate.ascii[codePoint] = testPredicate(predicate, codePoint, categories === 0 ? 0 : categoryBit(codePoint)) ? 1 : 0;
  }
  return predicate;
}

// ---------------------------------------------------------------------------
// Parser: RFC 9485 grammar to an AST (with the equivalent ECMAScript source, used
// only to document and test the translation).

type Node =
  | { type: "char"; predicate: Predicate }
  | { type: "seq"; items: Node[] }
  | { type: "alt"; items: Node[] }
  | { type: "repeat"; item: Node; min: number; max: number };

type Parsed = { node: Node; source: string };

// Characters that need a backslash to stand for themselves in an ECMAScript `u` pattern.
const jsSyntaxCharacters = new Set(["^", "$", "\\", ".", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|", "/"]);

// SingleCharEsc (RFC 9485): \( \) \* \+ \- \. \? \[ \\ \] \^ \n \r \t \{ \| \}
const singleCharEscapes = new Set(["(", ")", "*", "+", "-", ".", "?", "[", "\\", "]", "^", "n", "r", "t", "{", "|", "}"]);

function escapeValue(char: string): string {
  return char === "n" ? "\n" : char === "r" ? "\r" : char === "t" ? "\t" : char;
}

function isSurrogate(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code >= 0xd800 && code <= 0xdfff;
}

// NormalChar (RFC 9485): every character except . * + ? ( ) [ \ ] { | } and surrogates.
function isNormalChar(char: string): boolean {
  return !isSurrogate(char) && !"()*+.?[\\]{|}".includes(char);
}

function literalSource(char: string, inClass: boolean): string {
  if (char === "\n") return "\\n";
  if (char === "\r") return "\\r";
  if (char === "\t") return "\\t";
  if (jsSyntaxCharacters.has(char) || (inClass && char === "-")) return `\\${char}`;
  return char;
}

function charNode(char: string): Node {
  const codePoint = char.codePointAt(0) ?? 0;
  return { type: "char", predicate: makePredicate(false, [codePoint, codePoint], 0) };
}

class IRegexpParser {
  private readonly chars: string[];
  private index = 0;
  private depth = 0;

  constructor(pattern: string) {
    this.chars = Array.from(pattern);
    if (this.chars.length > MAX_IREGEXP_PATTERN_LENGTH) {
      throw new IRegexpError("pattern too long");
    }
  }

  parse(): Parsed {
    const parsed = this.parseAlternation();
    if (this.index !== this.chars.length) {
      throw new IRegexpError("unexpected character");
    }
    return parsed;
  }

  private peek(offset = 0): string | undefined {
    return this.chars[this.index + offset];
  }

  private parseAlternation(): Parsed {
    const branches: Parsed[] = [this.parseBranch()];
    while (this.peek() === "|") {
      this.index += 1;
      branches.push(this.parseBranch());
    }
    if (branches.length === 1) {
      return branches[0] as Parsed;
    }
    return {
      node: { type: "alt", items: branches.map((branch) => branch.node) },
      source: branches.map((branch) => branch.source).join("|")
    };
  }

  private parseBranch(): Parsed {
    const items: Node[] = [];
    let source = "";
    for (;;) {
      const char = this.peek();
      if (char === undefined || char === "|" || char === ")") {
        break;
      }
      const piece = this.parsePiece();
      items.push(piece.node);
      source += piece.source;
    }
    return { node: items.length === 1 ? (items[0] as Node) : { type: "seq", items }, source };
  }

  private parsePiece(): Parsed {
    const atom = this.parseAtom();
    const char = this.peek();
    let min: number;
    let max: number;
    let quantifier: string;
    if (char === "*" || char === "+" || char === "?") {
      this.index += 1;
      min = char === "+" ? 1 : 0;
      max = char === "?" ? 1 : Number.POSITIVE_INFINITY;
      quantifier = char;
    } else if (char === "{") {
      this.index += 1;
      const low = this.parseDigits();
      if (low === null) {
        throw new IRegexpError("invalid range quantifier");
      }
      min = Number(low);
      max = min;
      quantifier = `{${low}`;
      if (this.peek() === ",") {
        this.index += 1;
        const high = this.parseDigits();
        max = high === null ? Number.POSITIVE_INFINITY : Number(high);
        quantifier += `,${high ?? ""}`;
        if (max < min) {
          throw new IRegexpError("range quantifier out of order");
        }
      }
      if (this.peek() !== "}") {
        throw new IRegexpError("invalid range quantifier");
      }
      this.index += 1;
      quantifier += "}";
      if (!Number.isSafeInteger(min) || (max !== Number.POSITIVE_INFINITY && !Number.isSafeInteger(max))) {
        throw new IRegexpError("range quantifier too large");
      }
    } else {
      return atom;
    }
    return { node: { type: "repeat", item: atom.node, min, max }, source: atom.source + quantifier };
  }

  private parseDigits(): string | null {
    let digits = "";
    for (let char = this.peek(); char !== undefined && char >= "0" && char <= "9"; char = this.peek()) {
      digits += char;
      this.index += 1;
    }
    return digits === "" ? null : digits;
  }

  private parseAtom(): Parsed {
    const char = this.peek();
    if (char === undefined) {
      throw new IRegexpError("unexpected end of pattern");
    }
    if (char === "(") {
      this.index += 1;
      this.depth += 1;
      if (this.depth > MAX_IREGEXP_NESTING) {
        throw new IRegexpError("groups nested too deeply");
      }
      const inner = this.parseAlternation();
      if (this.peek() !== ")") {
        throw new IRegexpError("unclosed group");
      }
      this.index += 1;
      this.depth -= 1;
      return { node: inner.node, source: `(?:${inner.source})` };
    }
    if (char === ".") {
      this.index += 1;
      return { node: { type: "char", predicate: makePredicate(true, [10, 10, 13, 13], 0) }, source: "[^\\n\\r]" };
    }
    if (char === "[") {
      return this.parseClass();
    }
    if (char === "\\") {
      if (this.peek(1) === "p" || this.peek(1) === "P") {
        const category = this.parseCategory();
        return {
          node: { type: "char", predicate: makePredicate(false, [], category.category) },
          source: category.source
        };
      }
      const value = this.parseSingleCharEscape();
      return { node: charNode(value), source: literalSource(value, false) };
    }
    if (!isNormalChar(char)) {
      throw new IRegexpError("unexpected character");
    }
    this.index += 1;
    return { node: charNode(char), source: literalSource(char, false) };
  }

  private parseCategory(): { category: number; source: string } {
    const kind = this.peek(1) as string;
    this.index += 2;
    if (this.peek() !== "{") {
      throw new IRegexpError("invalid category escape");
    }
    this.index += 1;
    let name = "";
    while (this.peek() !== undefined && this.peek() !== "}") {
      name += this.peek();
      this.index += 1;
    }
    if (this.peek() !== "}" || !categoryPattern.test(name)) {
      throw new IRegexpError("invalid category escape");
    }
    this.index += 1;
    const mask = categoryMask(name);
    return { category: kind === "P" ? ALL_CATEGORIES - mask : mask, source: `\\${kind}{${name}}` };
  }

  // Parses a SingleCharEsc starting at a backslash and returns the character it stands for.
  private parseSingleCharEscape(): string {
    const char = this.peek(1);
    if (char === undefined || !singleCharEscapes.has(char)) {
      throw new IRegexpError("invalid escape");
    }
    this.index += 2;
    return escapeValue(char);
  }

  private parseClass(): Parsed {
    this.index += 1;
    let negated = false;
    let source = "[";
    if (this.peek() === "^") {
      this.index += 1;
      negated = true;
      source += "^";
    }
    const ranges: number[] = [];
    let categories = 0;
    let items = 0;
    if (this.peek() === "-") {
      this.index += 1;
      ranges.push(45, 45);
      source += "\\-";
      items += 1;
    }
    for (;;) {
      const char = this.peek();
      if (char === undefined) {
        throw new IRegexpError("unclosed character class");
      }
      if (char === "]") {
        break;
      }
      if (char === "-") {
        // Only allowed as the last character before "]".
        this.index += 1;
        if (this.peek() !== "]") {
          throw new IRegexpError("invalid character class");
        }
        ranges.push(45, 45);
        source += "\\-";
        items += 1;
        continue;
      }
      if (char === "\\" && (this.peek(1) === "p" || this.peek(1) === "P")) {
        const category = this.parseCategory();
        categories |= category.category;
        source += category.source;
        items += 1;
        continue;
      }
      const low = this.parseClassChar();
      if (this.peek() === "-" && this.peek(1) !== "]" && this.peek(1) !== undefined) {
        this.index += 1;
        if (this.peek() === "\\" && (this.peek(1) === "p" || this.peek(1) === "P")) {
          throw new IRegexpError("invalid character class range");
        }
        const high = this.parseClassChar();
        const lowCode = low.codePointAt(0) ?? 0;
        const highCode = high.codePointAt(0) ?? 0;
        if (lowCode > highCode) {
          throw new IRegexpError("character class range out of order");
        }
        ranges.push(lowCode, highCode);
        source += `${literalSource(low, true)}-${literalSource(high, true)}`;
      } else {
        const code = low.codePointAt(0) ?? 0;
        ranges.push(code, code);
        source += literalSource(low, true);
      }
      items += 1;
    }
    if (items === 0) {
      throw new IRegexpError("empty character class");
    }
    this.index += 1;
    return { node: { type: "char", predicate: makePredicate(negated, ranges, categories) }, source: `${source}]` };
  }

  private parseClassChar(): string {
    const char = this.peek();
    if (char === undefined) {
      throw new IRegexpError("unclosed character class");
    }
    if (char === "\\") {
      return this.parseSingleCharEscape();
    }
    if (char === "[" || char === "]" || char === "-" || isSurrogate(char)) {
      throw new IRegexpError("invalid character in class");
    }
    this.index += 1;
    return char;
  }
}

// ---------------------------------------------------------------------------
// Compiler: AST to automaton

const CHAR = 0;
const SPLIT = 1;
const EMPTY = 2;
const MATCH = 3;

type Program = {
  kind: Uint8Array;
  out1: Int32Array;
  out2: Int32Array;
  predicates: (Predicate | null)[];
  start: number;
  usesCategories: boolean;
};

// Upper bound of the states a node compiles to; used to refuse a pattern before building.
function stateBound(node: Node): number {
  switch (node.type) {
    case "char":
      return 1;
    case "seq":
      return node.items.reduce((sum, item) => sum + stateBound(item), 1);
    case "alt":
      return node.items.reduce((sum, item) => sum + stateBound(item) + 1, 0);
    case "repeat": {
      const copies = node.max === Number.POSITIVE_INFINITY ? node.min + 1 : node.max;
      return (stateBound(node.item) + 1) * Math.max(copies, 1) + 1;
    }
  }
}

type Fragment = { start: number; outs: number[] }; // outs: state * 2 + (0 for out1, 1 for out2)

class Builder {
  readonly kind: number[] = [];
  readonly out1: number[] = [];
  readonly out2: number[] = [];
  readonly predicates: (Predicate | null)[] = [];

  add(kind: number, predicate: Predicate | null = null): number {
    if (this.kind.length >= MAX_IREGEXP_STATES + 1) {
      throw new IRegexpError("pattern too large");
    }
    this.kind.push(kind);
    this.out1.push(-1);
    this.out2.push(-1);
    this.predicates.push(predicate);
    return this.kind.length - 1;
  }

  patch(outs: number[], target: number): void {
    for (const out of outs) {
      const state = out >> 1;
      if (out & 1) {
        this.out2[state] = target;
      } else {
        this.out1[state] = target;
      }
    }
  }

  build(node: Node): Fragment {
    switch (node.type) {
      case "char": {
        const state = this.add(CHAR, node.predicate);
        return { start: state, outs: [state * 2] };
      }
      case "seq": {
        if (node.items.length === 0) {
          const state = this.add(EMPTY);
          return { start: state, outs: [state * 2] };
        }
        const first = this.build(node.items[0] as Node);
        let outs = first.outs;
        for (let i = 1; i < node.items.length; i += 1) {
          const next = this.build(node.items[i] as Node);
          this.patch(outs, next.start);
          outs = next.outs;
        }
        return { start: first.start, outs };
      }
      case "alt": {
        const fragments = node.items.map((item) => this.build(item));
        let start = (fragments[fragments.length - 1] as Fragment).start;
        for (let i = fragments.length - 2; i >= 0; i -= 1) {
          const split = this.add(SPLIT);
          this.out1[split] = (fragments[i] as Fragment).start;
          this.out2[split] = start;
          start = split;
        }
        return { start, outs: fragments.flatMap((fragment) => fragment.outs) };
      }
      case "repeat": {
        let start = -1;
        let outs: number[] = [];
        const append = (fragment: Fragment) => {
          if (start === -1) {
            start = fragment.start;
          } else {
            this.patch(outs, fragment.start);
          }
          outs = fragment.outs;
        };
        for (let i = 0; i < node.min; i += 1) {
          append(this.build(node.item));
        }
        if (node.max === Number.POSITIVE_INFINITY) {
          const split = this.add(SPLIT);
          const body = this.build(node.item);
          this.out1[split] = body.start;
          this.patch(body.outs, split);
          append({ start: split, outs: [split * 2 + 1] });
        } else {
          const optionalOuts: number[] = [];
          for (let i = node.min; i < node.max; i += 1) {
            const split = this.add(SPLIT);
            const body = this.build(node.item);
            this.out1[split] = body.start;
            optionalOuts.push(split * 2 + 1);
            append({ start: split, outs: body.outs });
          }
          outs = outs.concat(optionalOuts);
        }
        if (start === -1) {
          const state = this.add(EMPTY);
          return { start: state, outs: [state * 2] };
        }
        return { start, outs };
      }
    }
  }
}

function compileProgram(node: Node): Program {
  if (stateBound(node) > MAX_IREGEXP_STATES * 4) {
    throw new IRegexpError("pattern too large");
  }
  const builder = new Builder();
  const fragment = builder.build(node);
  const match = builder.add(MATCH);
  builder.patch(fragment.outs, match);
  // The final match state is not counted.
  if (builder.kind.length - 1 > MAX_IREGEXP_STATES) {
    throw new IRegexpError("pattern too large");
  }
  return {
    kind: Uint8Array.from(builder.kind),
    out1: Int32Array.from(builder.out1),
    out2: Int32Array.from(builder.out2),
    predicates: builder.predicates,
    start: fragment.start,
    usesCategories: builder.predicates.some((predicate) => predicate !== null && predicate.categories !== 0)
  };
}

// ---------------------------------------------------------------------------
// Simulation

// Working memory is kept on the program and reused; run() is not re-entrant, which holds
// because predicates never call back into the matcher.
type Workspace = {
  current: Int32Array;
  next: Int32Array;
  marks: Uint32Array;
  stack: Int32Array;
  generation: number;
};

const workspaces = new WeakMap<Program, Workspace>();

function workspaceFor(program: Program): Workspace {
  let workspace = workspaces.get(program);
  if (!workspace) {
    const size = program.kind.length;
    workspace = {
      current: new Int32Array(size),
      next: new Int32Array(size),
      marks: new Uint32Array(size),
      stack: new Int32Array(size * 2 + 2),
      generation: 0
    };
    workspaces.set(program, workspace);
  }
  if (workspace.generation > 0xfff00000) {
    workspace.marks.fill(0);
    workspace.generation = 0;
  }
  return workspace;
}

function run(program: Program, input: string, anchored: boolean): boolean {
  const { kind, out1, out2, predicates, start, usesCategories } = program;
  const workspace = workspaceFor(program);
  const { marks, stack } = workspace;
  let current = workspace.current;
  let next = workspace.next;
  let generation = workspace.generation + 1;
  let matched = false;

  // Adds `state` and every state reachable from it without consuming a character.
  const close = (list: Int32Array, count: number, state: number): number => {
    let top = 0;
    stack[top++] = state;
    while (top > 0) {
      const s = stack[--top] as number;
      if (s < 0 || marks[s] === generation) {
        continue;
      }
      marks[s] = generation;
      const k = kind[s];
      if (k === SPLIT) {
        stack[top++] = out2[s] as number;
        stack[top++] = out1[s] as number;
      } else if (k === EMPTY) {
        stack[top++] = out1[s] as number;
      } else {
        if (k === MATCH) {
          matched = true;
        }
        list[count++] = s;
      }
    }
    return count;
  };

  let count = close(current, 0, start);
  const length = input.length;
  let index = 0;
  let result: boolean | null = null;
  let steps = 0;
  while (index < length) {
    steps += count;
    if (!anchored && matched) {
      result = true;
      break;
    }
    if (count === 0 && anchored) {
      result = false;
      break;
    }
    let codePoint = input.charCodeAt(index);
    index += 1;
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && index < length) {
      const low = input.charCodeAt(index);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = (codePoint - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
        index += 1;
      }
    }
    const categoryOf = usesCategories && codePoint >= 128 ? categoryBit(codePoint) : 0;
    stepCounter += 1;
    const step = stepCounter;
    generation += 1;
    matched = false;
    let nextCount = 0;
    for (let i = 0; i < count; i += 1) {
      const s = current[i] as number;
      if (kind[s] === CHAR) {
        const predicate = predicates[s] as Predicate;
        let hit: boolean;
        if (codePoint < 128) {
          hit = predicate.ascii[codePoint] === 1;
        } else if (predicate.step === step) {
          hit = predicate.stepResult;
        } else {
          hit = testPredicate(predicate, codePoint, categoryOf);
          predicate.step = step;
          predicate.stepResult = hit;
        }
        if (hit) {
          nextCount = close(next, nextCount, out1[s] as number);
        }
      }
    }
    if (!anchored) {
      nextCount = close(next, nextCount, start);
    }
    const swap = current;
    current = next;
    next = swap;
    count = nextCount;
  }
  workspace.generation = generation;
  lastRunSteps = steps + index;
  return result ?? matched;
}

/** Active states summed over the characters read by the last run (for the work budget). */
let lastRunSteps = 0;

/** Automaton steps that count as one unit of work (see chargeWork). */
const REGEX_STEPS_PER_WORK_UNIT = 4;

/**
 * Longest string kept in the per-query memo. Longer strings are matched each time and
 * charged for it: hashing them for a map is not proportional to their length in every
 * engine, so a memo of many long strings could cost more per lookup than its length.
 */
const MAX_MEMO_INPUT = 16384;

function runCharged(program: Program, input: string, anchored: boolean): boolean {
  const result = run(program, input, anchored);
  // Short runs are free, like short strings elsewhere (see chargeChars).
  if (lastRunSteps >= 64) {
    chargeWork(Math.floor(lastRunSteps / REGEX_STEPS_PER_WORK_UNIT));
  }
  return result;
}

// ---------------------------------------------------------------------------
// Public helpers

type Compiled = { program: Program; source: string };

const cache = new BoundedCache<Compiled | null>("I-Regexp", MAX_CACHE_ENTRIES, MAX_CACHE_PATTERN_UNITS);

// Results of one query: pattern -> [search results, match results] by string. The same
// pattern and string (one root value tested from every item, or a string revisited by
// nested descendant filters) is matched once per query. The memo belongs to the query
// and is dropped when it ends, so it holds only strings the query already holds.
type QueryMemo = Map<string, [Map<string, boolean>, Map<string, boolean>]>;

let activeMemo: QueryMemo | null = null;

/** Runs `evaluate` with a result memo for match()/search(); nested calls share it. */
export function withRegexMemo<T>(evaluate: () => T): T {
  if (activeMemo !== null) {
    return evaluate();
  }
  activeMemo = new Map();
  try {
    return evaluate();
  } finally {
    activeMemo = null;
  }
}

function compile(pattern: string): Compiled | null {
  const cached = cache.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  let compiled: Compiled | null = null;
  // Length check first, before any parsing work (a code point is at most 2 units).
  if (pattern.length <= MAX_IREGEXP_PATTERN_LENGTH * 2) {
    // Compiling reads the pattern and builds at most MAX_IREGEXP_STATES states.
    chargeChars(pattern.length);
    try {
      const parsed = new IRegexpParser(pattern).parse();
      compiled = { program: compileProgram(parsed.node), source: parsed.source };
      chargeWork(compiled.program.kind.length);
    } catch (error) {
      if (!(error instanceof IRegexpError)) {
        throw error;
      }
    }
  }
  cache.set(pattern, compiled);
  return compiled;
}

function matchCompiled(pattern: string, compiled: Compiled, value: string, anchored: boolean): boolean {
  if (activeMemo === null || value.length > MAX_MEMO_INPUT) {
    return runCharged(compiled.program, value, anchored);
  }
  // A memo lookup reads the string once.
  chargeChars(value.length);
  let entry = activeMemo.get(pattern);
  if (!entry) {
    entry = [new Map(), new Map()];
    activeMemo.set(pattern, entry);
  }
  const memo = entry[anchored ? 1 : 0];
  const known = memo.get(value);
  if (known !== undefined) {
    return known;
  }
  const result = runCharged(compiled.program, value, anchored);
  memo.set(value, result);
  return result;
}

/** True when `pattern` is valid I-Regexp and within the length, nesting and state limits. */
export function isAcceptedIRegexp(pattern: string): boolean {
  return compile(pattern) !== null;
}

/**
 * The ECMAScript (`u` flag) source equivalent to an accepted pattern (RFC 9485,
 * section 5.3), or null. Not used for matching; kept to document and test the
 * matcher against the ECMAScript semantics.
 */
export function translateIRegexp(pattern: string): string | null {
  return compile(pattern)?.source ?? null;
}

/** RFC 9535 match(): the whole string matches the pattern. */
export function iregexpMatch(value: unknown, pattern: unknown): boolean {
  if (typeof value !== "string" || typeof pattern !== "string" || value.length > MAX_IREGEXP_INPUT) {
    return false;
  }
  const compiled = compile(pattern);
  return compiled !== null && matchCompiled(pattern, compiled, value, true);
}

/** RFC 9535 search(): some substring matches the pattern. */
export function iregexpSearch(value: unknown, pattern: unknown): boolean {
  if (typeof value !== "string" || typeof pattern !== "string" || value.length > MAX_IREGEXP_INPUT) {
    return false;
  }
  const compiled = compile(pattern);
  return compiled !== null && matchCompiled(pattern, compiled, value, false);
}
