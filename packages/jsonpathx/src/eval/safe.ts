/**
 * Interpreter for `eval: 'safe'` filter and script expressions.
 *
 * Expressions are parsed into a small AST by a restricted grammar and evaluated here.
 * Nothing is compiled to JavaScript. The grammar has literals, the context names
 * (`@`, `@parent`, `@property`, `@parentProperty`, `@root`, `@path`), sandbox names,
 * member access to own data properties, unary/arithmetic/comparison/logical operators,
 * the conditional operator, calls to sandbox functions and to the RFC 9535 functions,
 * and a fixed set of string/array methods implemented below. Anything else is a parse
 * error. See docs: core/SANDBOX.md.
 */
import { contextPath, type EvalContext } from "../evaluator/context.js";
import { BoundedCache, QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS } from "../core/bounded-cache.js";
import { ParseError } from "../parser/errors.js";
import { iregexpMatch, iregexpSearch } from "../filter/iregexp.js";
import { MEMBER_WORK, chargeChars, chargeWork } from "../evaluator/limits.js";

export const MAX_SAFE_EXPRESSION_LENGTH = 4096;
export const MAX_SAFE_EXPRESSION_DEPTH = 64;

export class SafeEvalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeEvalError";
  }
}

type ContextName = "value" | "parent" | "property" | "parentProperty" | "root" | "path";
type MethodName = "includes" | "startsWith" | "endsWith" | "indexOf" | "toLowerCase" | "toUpperCase" | "trim";
type BinaryOperator =
  | "+" | "-" | "*" | "/" | "%"
  | "<" | "<=" | ">" | ">="
  | "==" | "!=" | "===" | "!=="
  | "&&" | "||" | "??";

type Node =
  | { type: "Literal"; value: unknown }
  | { type: "Context"; name: ContextName }
  | { type: "Name"; name: string }
  | { type: "Member"; object: Node; key: Node }
  | { type: "Unary"; operator: "!" | "-" | "+"; operand: Node }
  | { type: "Binary"; operator: BinaryOperator; left: Node; right: Node }
  | { type: "Conditional"; test: Node; consequent: Node; alternate: Node }
  | { type: "Call"; name: string; args: Node[] }
  | { type: "Method"; object: Node; name: MethodName; args: Node[] };

type Program = { root: Node; names: string[]; calls: string[] };

const forbiddenNames = new Set(["constructor", "__proto__", "prototype"]);
const methodNames = new Set<string>(["includes", "startsWith", "endsWith", "indexOf", "toLowerCase", "toUpperCase", "trim"]);
const builtinFunctions = new Set(["length", "count", "value", "match", "search"]);
const contextNames: Record<string, ContextName> = {
  "@": "value",
  "@parent": "parent",
  "@property": "property",
  "@parentProperty": "parentProperty",
  "@root": "root",
  "@path": "path"
};
const keywordLiterals: Record<string, unknown> = {
  true: true,
  false: false,
  null: null,
  undefined: undefined,
  NaN: Number.NaN,
  Infinity: Number.POSITIVE_INFINITY
};

// Intrinsics captured once, so the interpreter never looks methods up on values.
const hasOwn = Object.prototype.hasOwnProperty;
const getOwnDescriptor = Reflect.getOwnPropertyDescriptor;
const apply = Reflect.apply;
const isArray = Array.isArray;
const stringIncludes = String.prototype.includes;
const stringStartsWith = String.prototype.startsWith;
const stringEndsWith = String.prototype.endsWith;
const stringIndexOf = String.prototype.indexOf;
const stringToLowerCase = String.prototype.toLowerCase;
const stringToUpperCase = String.prototype.toUpperCase;
const stringTrim = String.prototype.trim;

const programCache = new BoundedCache<Program>("safe program", QUERY_CACHE_ENTRIES, QUERY_CACHE_KEY_UNITS);

// ---------------------------------------------------------------------------
// Lexer

type Token =
  | { kind: "number"; value: number; index: number }
  | { kind: "string"; value: string; index: number }
  | { kind: "name"; value: string; index: number }
  | { kind: "context"; value: ContextName; index: number }
  | { kind: "punct"; value: string; index: number }
  | { kind: "end"; index: number };

const punctuators = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "??", "(", ")", "[", "]", ".", ",", "?", ":", "!", "+", "-", "*", "/", "%", "<", ">"];

function isNameStart(char: string): boolean {
  return (char >= "a" && char <= "z") || (char >= "A" && char <= "Z") || char === "_" || char === "$";
}

function isNamePart(char: string): boolean {
  return isNameStart(char) || isDigit(char);
}

function isDigit(char: string): boolean {
  return char >= "0" && char <= "9";
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i] as string;
    if (char === " " || char === "\t" || char === "\n" || char === "\r") {
      i += 1;
      continue;
    }
    const start = i;
    if (char === "@") {
      i += 1;
      while (i < source.length && isNamePart(source[i] as string)) {
        i += 1;
      }
      const text = source.slice(start, i);
      const name = contextNames[text];
      if (!name) {
        throw new ParseError(`Safe eval: unknown context name ${text}`, start);
      }
      tokens.push({ kind: "context", value: name, index: start });
      continue;
    }
    if (isNameStart(char)) {
      while (i < source.length && isNamePart(source[i] as string)) {
        i += 1;
      }
      tokens.push({ kind: "name", value: source.slice(start, i), index: start });
      continue;
    }
    if (isDigit(char) || (char === "." && isDigit(source[i + 1] ?? ""))) {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(source.slice(i));
      if (!match) {
        throw new ParseError("Safe eval: invalid number", start);
      }
      i += match[0].length;
      const next = source[i] ?? "";
      if (isNamePart(next) || next === ".") {
        throw new ParseError("Safe eval: invalid number", start);
      }
      tokens.push({ kind: "number", value: Number(match[0]), index: start });
      continue;
    }
    if (char === "'" || char === '"') {
      const [value, end] = readString(source, i);
      tokens.push({ kind: "string", value, index: start });
      i = end;
      continue;
    }
    const punct = punctuators.find((candidate) => source.startsWith(candidate, i));
    if (!punct) {
      throw new ParseError(`Safe eval: unexpected character ${JSON.stringify(char)}`, start);
    }
    // Reject operators the grammar does not have but whose prefix it does.
    const following = source[i + punct.length] ?? "";
    if (
      ((punct === "*" || punct === "+" || punct === "-" || punct === "/" || punct === "%") && (following === "=" || following === punct)) ||
      ((punct === "<" || punct === ">") && following === punct) ||
      (punct === "/" && following === "*") ||
      (punct === "?" && following === "." && !isDigit(source[i + 2] ?? ""))
    ) {
      throw new ParseError("Safe eval: operator not allowed", start);
    }
    tokens.push({ kind: "punct", value: punct, index: start });
    i += punct.length;
  }
  tokens.push({ kind: "end", index: source.length });
  return tokens;
}

function readString(source: string, start: number): [string, number] {
  const quote = source[start];
  let value = "";
  let i = start + 1;
  while (i < source.length) {
    const char = source[i] as string;
    if (char === quote) {
      return [value, i + 1];
    }
    if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") {
      break;
    }
    if (char !== "\\") {
      value += char;
      i += 1;
      continue;
    }
    const next = source[i + 1] ?? "";
    i += 2;
    switch (next) {
      case "\\":
      case "'":
      case '"':
        value += next;
        break;
      case "n":
        value += "\n";
        break;
      case "r":
        value += "\r";
        break;
      case "t":
        value += "\t";
        break;
      case "b":
        value += "\b";
        break;
      case "f":
        value += "\f";
        break;
      case "v":
        value += "\v";
        break;
      case "0":
        if (isDigit(source[i] ?? "")) {
          throw new ParseError("Safe eval: invalid string escape", i - 2);
        }
        value += "\0";
        break;
      case "x": {
        const hex = source.slice(i, i + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          throw new ParseError("Safe eval: invalid string escape", i - 2);
        }
        value += String.fromCharCode(Number.parseInt(hex, 16));
        i += 2;
        break;
      }
      case "u": {
        let hex: string;
        if (source[i] === "{") {
          const close = source.indexOf("}", i);
          hex = close === -1 ? "" : source.slice(i + 1, close);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex) || Number.parseInt(hex, 16) > 0x10ffff) {
            throw new ParseError("Safe eval: invalid string escape", i - 2);
          }
          i = close + 1;
          value += String.fromCodePoint(Number.parseInt(hex, 16));
        } else {
          hex = source.slice(i, i + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            throw new ParseError("Safe eval: invalid string escape", i - 2);
          }
          i += 4;
          value += String.fromCharCode(Number.parseInt(hex, 16));
        }
        break;
      }
      default:
        throw new ParseError("Safe eval: invalid string escape", i - 2);
    }
  }
  throw new ParseError("Safe eval: unterminated string", start);
}

// ---------------------------------------------------------------------------
// Parser (recursive descent)

const binaryPrecedence: Record<string, number> = {
  "??": 1,
  "||": 2,
  "&&": 3,
  "==": 4,
  "!=": 4,
  "===": 4,
  "!==": 4,
  "<": 5,
  "<=": 5,
  ">": 5,
  ">=": 5,
  "+": 6,
  "-": 6,
  "*": 7,
  "/": 7,
  "%": 7
};

class Parser {
  private position = 0;
  private nesting = 0;
  readonly names = new Set<string>();
  readonly calls = new Set<string>();

  constructor(private readonly tokens: Token[]) {}

  parseProgram(): Node {
    const node = this.parseExpression();
    const token = this.peek();
    if (token.kind !== "end") {
      throw new ParseError("Safe eval: unexpected token", token.index);
    }
    return node;
  }

  private peek(): Token {
    return this.tokens[this.position] as Token;
  }

  private next(): Token {
    const token = this.tokens[this.position] as Token;
    this.position += 1;
    return token;
  }

  private isPunct(value: string): boolean {
    const token = this.peek();
    return token.kind === "punct" && token.value === value;
  }

  private expect(value: string): void {
    const token = this.next();
    if (token.kind !== "punct" || token.value !== value) {
      throw new ParseError(`Safe eval: expected ${value}`, token.index);
    }
  }

  private enter(): void {
    this.nesting += 1;
    if (this.nesting > MAX_SAFE_EXPRESSION_DEPTH) {
      throw new ParseError("Safe eval: expression is nested too deeply", this.peek().index);
    }
  }

  private leave(): void {
    this.nesting -= 1;
  }

  private parseExpression(): Node {
    this.enter();
    const test = this.parseBinary(1);
    let result = test;
    if (this.isPunct("?")) {
      this.next();
      const consequent = this.parseExpression();
      this.expect(":");
      const alternate = this.parseExpression();
      result = { type: "Conditional", test, consequent, alternate };
    }
    this.leave();
    return result;
  }

  private parseBinary(minPrecedence: number): Node {
    let left = this.parseUnary();
    for (;;) {
      const token = this.peek();
      if (token.kind !== "punct") {
        break;
      }
      const precedence = binaryPrecedence[token.value];
      if (precedence === undefined || precedence < minPrecedence) {
        break;
      }
      this.next();
      const right = this.parseBinary(precedence + 1);
      left = { type: "Binary", operator: token.value as BinaryOperator, left, right };
    }
    return left;
  }

  private parseUnary(): Node {
    const token = this.peek();
    if (token.kind === "punct" && (token.value === "!" || token.value === "-" || token.value === "+")) {
      this.next();
      this.enter();
      const operand = this.parseUnary();
      this.leave();
      return { type: "Unary", operator: token.value, operand };
    }
    return this.parsePostfix(this.parsePrimary());
  }

  private parsePrimary(): Node {
    const token = this.next();
    switch (token.kind) {
      case "number":
      case "string":
        return { type: "Literal", value: token.value };
      case "context":
        return { type: "Context", name: token.value };
      case "name": {
        if (hasOwn.call(keywordLiterals, token.value)) {
          return { type: "Literal", value: keywordLiterals[token.value] };
        }
        if (forbiddenNames.has(token.value)) {
          throw new SafeEvalError(`Unsafe identifier in safe eval: ${token.value}`);
        }
        if (this.isPunct("(")) {
          this.next();
          const args = this.parseArguments();
          this.calls.add(token.value);
          return { type: "Call", name: token.value, args };
        }
        this.names.add(token.value);
        return { type: "Name", name: token.value };
      }
      case "punct":
        if (token.value === "(") {
          const inner = this.parseExpression();
          this.expect(")");
          return inner;
        }
        throw new ParseError(`Safe eval: unexpected ${token.value}`, token.index);
      default:
        throw new ParseError("Safe eval: unexpected end of expression", token.index);
    }
  }

  private parseArguments(): Node[] {
    const args: Node[] = [];
    if (this.isPunct(")")) {
      this.next();
      return args;
    }
    for (;;) {
      args.push(this.parseExpression());
      if (this.isPunct(",")) {
        this.next();
        continue;
      }
      this.expect(")");
      return args;
    }
  }

  private parsePostfix(node: Node): Node {
    let result = node;
    for (;;) {
      if (this.isPunct(".")) {
        this.next();
        const name = this.next();
        if (name.kind !== "name") {
          throw new ParseError("Safe eval: expected a member name", name.index);
        }
        if (forbiddenNames.has(name.value)) {
          throw new SafeEvalError(`Unsafe member in safe eval: ${name.value}`);
        }
        if (this.isPunct("(")) {
          if (!methodNames.has(name.value)) {
            throw new ParseError(`Safe eval: method ${name.value}() is not allowed`, name.index);
          }
          this.next();
          const args = this.parseArguments();
          result = { type: "Method", object: result, name: name.value as MethodName, args };
          continue;
        }
        result = { type: "Member", object: result, key: { type: "Literal", value: name.value } };
        continue;
      }
      if (this.isPunct("[")) {
        this.next();
        const key = this.parseExpression();
        this.expect("]");
        if (key.type === "Literal" && typeof key.value === "string" && forbiddenNames.has(key.value)) {
          throw new SafeEvalError(`Unsafe member in safe eval: ${key.value}`);
        }
        if (this.isPunct("(")) {
          throw new ParseError("Safe eval: computed method calls are not allowed", this.peek().index);
        }
        result = { type: "Member", object: result, key };
        continue;
      }
      if (this.isPunct("(")) {
        throw new ParseError("Safe eval: only sandbox functions and listed methods can be called", this.peek().index);
      }
      return result;
    }
  }
}

function depthOf(node: Node): number {
  switch (node.type) {
    case "Literal":
    case "Context":
    case "Name":
      return 1;
    case "Member":
      return 1 + Math.max(depthOf(node.object), depthOf(node.key));
    case "Unary":
      return 1 + depthOf(node.operand);
    case "Binary":
      return 1 + Math.max(depthOf(node.left), depthOf(node.right));
    case "Conditional":
      return 1 + Math.max(depthOf(node.test), depthOf(node.consequent), depthOf(node.alternate));
    case "Call":
      return 1 + node.args.reduce((max, arg) => Math.max(max, depthOf(arg)), 0);
    case "Method":
      return 1 + node.args.reduce((max, arg) => Math.max(max, depthOf(arg)), depthOf(node.object));
  }
}

export function parseSafeExpression(source: string): Program {
  const cached = programCache.get(source);
  if (cached) {
    return cached;
  }
  if (source.length > MAX_SAFE_EXPRESSION_LENGTH) {
    throw new ParseError(`Safe eval: expression is longer than ${MAX_SAFE_EXPRESSION_LENGTH} characters`, 0);
  }
  const parser = new Parser(tokenize(source));
  const root = parser.parseProgram();
  if (depthOf(root) > MAX_SAFE_EXPRESSION_DEPTH) {
    throw new ParseError("Safe eval: expression is nested too deeply", 0);
  }
  const program: Program = { root, names: [...parser.names], calls: [...parser.calls] };
  programCache.set(source, program);
  return program;
}

// ---------------------------------------------------------------------------
// Evaluation

type Scope = {
  context: EvalContext;
  root: unknown;
  sandbox: Record<string, unknown>;
};

function describe(value: unknown): string {
  return value === null ? "null" : typeof value;
}

function checkKey(key: string): void {
  if (forbiddenNames.has(key)) {
    throw new SafeEvalError(`Unsafe member in safe eval: ${key}`);
  }
}

function readOwnData(target: object, key: string): unknown {
  const descriptor = getOwnDescriptor(target, key);
  if (!descriptor) {
    return undefined;
  }
  if (!hasOwn.call(descriptor, "value")) {
    throw new SafeEvalError(`Safe eval: accessor property ${JSON.stringify(key)} is not data`);
  }
  const value = descriptor.value;
  if (typeof value === "function") {
    throw new SafeEvalError(`Safe eval: property ${JSON.stringify(key)} is a function, not data`);
  }
  return value;
}

function toPropertyKey(key: unknown): string {
  if (typeof key === "string") {
    return key;
  }
  if (typeof key === "number" || typeof key === "boolean" || key === null || key === undefined) {
    return String(key);
  }
  throw new SafeEvalError(`Safe eval: a member name must be a string or a number, not ${describe(key)}`);
}

function getMember(object: unknown, rawKey: unknown): unknown {
  const key = toPropertyKey(rawKey);
  checkKey(key);
  if (object === null || object === undefined) {
    throw new SafeEvalError(`Safe eval: cannot read ${JSON.stringify(key)} of ${String(object)}`);
  }
  if (typeof object === "string") {
    if (key === "length") {
      return object.length;
    }
    if (/^(?:0|[1-9]\d*)$/.test(key)) {
      const index = Number(key);
      return index < object.length ? object[index] : undefined;
    }
    return undefined;
  }
  if (typeof object === "function") {
    throw new SafeEvalError("Safe eval: functions are not data");
  }
  if (typeof object !== "object") {
    return undefined;
  }
  return readOwnData(object, key);
}

function isPrimitive(value: unknown): value is string | number | boolean | null | undefined {
  return value === null || (typeof value !== "object" && typeof value !== "function" && typeof value !== "symbol" && typeof value !== "bigint");
}

function toPrimitive(value: unknown): string | number | boolean | null | undefined {
  if (typeof value === "bigint") {
    return Number(value);
  }
  return isPrimitive(value) ? value : undefined;
}

function isConvertible(value: unknown): boolean {
  return isPrimitive(value) || typeof value === "bigint";
}

function toNumber(value: unknown): number {
  return isConvertible(value) ? Number(toPrimitive(value)) : Number.NaN;
}

function evaluateBinary(operator: BinaryOperator, left: unknown, right: unknown): unknown {
  switch (operator) {
    case "===":
      chargeStringPair(left, right);
      return left === right;
    case "!==":
      chargeStringPair(left, right);
      return left !== right;
    case "==":
    case "!=": {
      let equal: boolean;
      chargeStringPair(left, right);
      if (isConvertible(left) && isConvertible(right)) {
        // eslint-disable-next-line eqeqeq
        equal = toPrimitive(left) == toPrimitive(right);
      } else {
        equal = left === right;
      }
      return operator === "==" ? equal : !equal;
    }
    case "<":
    case "<=":
    case ">":
    case ">=": {
      if (!isConvertible(left) || !isConvertible(right)) {
        return false;
      }
      const a = toPrimitive(left) as number;
      const b = toPrimitive(right) as number;
      chargeStringPair(a, b);
      return operator === "<" ? a < b : operator === "<=" ? a <= b : operator === ">" ? a > b : a >= b;
    }
    case "+": {
      if (!isConvertible(left) || !isConvertible(right)) {
        return Number.NaN;
      }
      const a = toPrimitive(left);
      const b = toPrimitive(right);
      if (typeof a === "string" || typeof b === "string") {
        const joined = String(a) + String(b);
        chargeChars(joined.length);
        return joined;
      }
      return Number(a) + Number(b);
    }
    case "-":
      return toNumber(left) - toNumber(right);
    case "*":
      return toNumber(left) * toNumber(right);
    case "/":
      return toNumber(left) / toNumber(right);
    case "%":
      return toNumber(left) % toNumber(right);
    default:
      throw new SafeEvalError(`Safe eval: unknown operator ${operator}`);
  }
}

/** Charges comparing two strings by the length both have; anything else is free. */
function chargeStringPair(left: unknown, right: unknown): void {
  if (typeof left === "string" && typeof right === "string") {
    chargeChars(Math.min(left.length, right.length));
  }
}

function resolveName(name: string, sandbox: Record<string, unknown>): unknown {
  if (!hasOwn.call(sandbox, name)) {
    throw new SafeEvalError(`Unsafe identifier in safe eval: ${name}`);
  }
  const descriptor = getOwnDescriptor(sandbox, name);
  if (!descriptor || !hasOwn.call(descriptor, "value")) {
    throw new SafeEvalError(`Safe eval: sandbox entry ${name} is not data`);
  }
  return descriptor.value;
}

function checkData(value: unknown, what: string): unknown {
  if (typeof value === "function") {
    throw new SafeEvalError(`Safe eval: ${what} is a function, not data`);
  }
  return value;
}

function codePointLength(value: string): number {
  chargeChars(value.length);
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const nextCode = value.charCodeAt(i + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function callBuiltin(name: string, args: unknown[]): unknown {
  const [first, second] = args;
  switch (name) {
    case "length":
      if (typeof first === "string") {
        return codePointLength(first);
      }
      if (isArray(first)) {
        return first.length;
      }
      if (first !== null && typeof first === "object") {
        const count = Object.keys(first).length;
        chargeWork(count * MEMBER_WORK);
        return count;
      }
      return undefined;
    case "count":
      return first === undefined ? 0 : 1;
    case "value":
      return first;
    case "match":
      return iregexpMatch(first, second);
    case "search":
      return iregexpSearch(first, second);
    default:
      throw new SafeEvalError(`Unsafe identifier in safe eval: ${name}`);
  }
}

function methodArgument(value: unknown, method: string): string {
  if (!isConvertible(value)) {
    throw new SafeEvalError(`Safe eval: ${method}() takes a string, number or boolean argument`);
  }
  return String(toPrimitive(value));
}

function positionArgument(value: unknown): number | undefined {
  return value === undefined ? undefined : toNumber(value);
}

function arrayIndexOf(array: unknown[], needle: unknown, from: number | undefined, sameValueZero: boolean): number {
  const length = array.length;
  let start = from === undefined || Number.isNaN(from) ? 0 : Math.trunc(from);
  if (start < 0) {
    start = Math.max(0, length + start);
  }
  for (let i = start; i < length; i += 1) {
    chargeWork(1);
    const element = readOwnData(array, String(i));
    if (element === needle || (sameValueZero && Number.isNaN(element) && Number.isNaN(needle))) {
      return i;
    }
  }
  return -1;
}

function callMethod(name: MethodName, target: unknown, args: unknown[]): unknown {
  if (typeof target === "string") {
    chargeChars(target.length);
    switch (name) {
      case "toLowerCase":
        return apply(stringToLowerCase, target, []);
      case "toUpperCase":
        return apply(stringToUpperCase, target, []);
      case "trim":
        return apply(stringTrim, target, []);
      case "includes":
        return apply(stringIncludes, target, [methodArgument(args[0], name), positionArgument(args[1])]);
      case "startsWith":
        return apply(stringStartsWith, target, [methodArgument(args[0], name), positionArgument(args[1])]);
      case "endsWith":
        return apply(stringEndsWith, target, [methodArgument(args[0], name), positionArgument(args[1])]);
      case "indexOf":
        return apply(stringIndexOf, target, [methodArgument(args[0], name), positionArgument(args[1])]);
    }
  }
  if (isArray(target) && (name === "includes" || name === "indexOf")) {
    const index = arrayIndexOf(target, args[0], positionArgument(args[1]), name === "includes");
    return name === "includes" ? index !== -1 : index;
  }
  throw new SafeEvalError(`Safe eval: ${name}() is not available on ${describe(target)}`);
}

function evaluateNode(node: Node, scope: Scope): unknown {
  switch (node.type) {
    case "Literal":
      return node.value;
    case "Context": {
      const { context } = scope;
      switch (node.name) {
        case "value":
          return context.value;
        case "parent":
          return context.parent;
        case "property":
        case "parentProperty":
          return context.parentProperty;
        case "root":
          return scope.root;
        case "path":
          return contextPath(context);
      }
      return undefined;
    }
    case "Name":
      return checkData(resolveName(node.name, scope.sandbox), `sandbox entry ${node.name}`);
    case "Member":
      return getMember(evaluateNode(node.object, scope), evaluateNode(node.key, scope));
    case "Unary": {
      const operand = evaluateNode(node.operand, scope);
      if (node.operator === "!") {
        return !operand;
      }
      const number = toNumber(operand);
      return node.operator === "-" ? -number : number;
    }
    case "Binary": {
      const left = evaluateNode(node.left, scope);
      if (node.operator === "&&") {
        return left ? evaluateNode(node.right, scope) : left;
      }
      if (node.operator === "||") {
        return left ? left : evaluateNode(node.right, scope);
      }
      if (node.operator === "??") {
        return left === null || left === undefined ? evaluateNode(node.right, scope) : left;
      }
      return evaluateBinary(node.operator, left, evaluateNode(node.right, scope));
    }
    case "Conditional":
      return evaluateNode(node.test, scope) ? evaluateNode(node.consequent, scope) : evaluateNode(node.alternate, scope);
    case "Call": {
      const args = node.args.map((arg) => evaluateNode(arg, scope));
      if (hasOwn.call(scope.sandbox, node.name)) {
        const fn = resolveName(node.name, scope.sandbox);
        if (typeof fn !== "function") {
          throw new SafeEvalError(`Safe eval: sandbox entry ${node.name} is not a function`);
        }
        return checkData(apply(fn as (...values: unknown[]) => unknown, undefined, args), `the result of ${node.name}()`);
      }
      return callBuiltin(node.name, args);
    }
    case "Method":
      return callMethod(node.name, evaluateNode(node.object, scope), node.args.map((arg) => evaluateNode(arg, scope)));
  }
}

export function evaluateSafeExpression(
  source: string,
  context: EvalContext,
  root: unknown,
  sandbox: Record<string, unknown>
): unknown {
  const program = parseSafeExpression(source);
  for (const name of program.names) {
    if (!hasOwn.call(sandbox, name)) {
      throw new SafeEvalError(`Unsafe identifier in safe eval: ${name}`);
    }
  }
  for (const name of program.calls) {
    if (!hasOwn.call(sandbox, name) && !builtinFunctions.has(name)) {
      throw new SafeEvalError(`Unsafe identifier in safe eval: ${name}`);
    }
  }
  return evaluateNode(program.root, { context, root, sandbox });
}
