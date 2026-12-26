import type { PathKey } from "./evaluator/context.js";
import { parsePath, normalizePath } from "./parser/index.js";
import type { PathNode, SelectorNode } from "./ast/index.js";
import {
  escapePointerToken,
  formatName,
  isCanonicalIndex,
  unescapePointerToken
} from "./results/path.js";

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export type PathComponentType =
  | "root"
  | "property"
  | "index"
  | "wildcard"
  | "slice"
  | "filter"
  | "recursive";

export type PathComponent = {
  type: PathComponentType;
  value: string | number;
};

export function toPathArray(pathString: string): PathKey[] {
  if (!pathString || pathString === "$") {
    return ["$"];
  }
  const components: PathKey[] = ["$"];
  let remaining = pathString.startsWith("$") ? pathString.slice(1) : pathString;

  while (remaining.length > 0) {
    if (remaining[0] === ".") {
      remaining = remaining.slice(1);
      if (remaining[0] === ".") {
        components.push(".." as unknown as PathKey);
        remaining = remaining.slice(1);
        continue;
      }
    }

    if (remaining[0] === "[") {
      const quote = remaining[1];
      if (quote === "'" || quote === "\"") {
        const end = findClosingQuote(remaining, 2, quote);
        if (end === -1 || remaining[end + 1] !== "]") {
          throw new Error(`Invalid path: unterminated quoted name in "${pathString}"`);
        }
        components.push(decodeQuotedName(remaining.slice(1, end + 1), pathString));
        remaining = remaining.slice(end + 2);
        continue;
      }
      const closeIndex = remaining.indexOf("]");
      if (closeIndex === -1) {
        throw new Error(`Invalid path: missing closing bracket in "${pathString}"`);
      }
      const content = remaining.slice(1, closeIndex);
      components.push(/^-?[0-9]+$/.test(content) ? Number(content) : content);
      remaining = remaining.slice(closeIndex + 1);
      continue;
    }

    const nextDot = remaining.indexOf(".");
    const nextBracket = remaining.indexOf("[");
    let endIndex: number;
    if (nextDot === -1 && nextBracket === -1) {
      endIndex = remaining.length;
    } else if (nextDot === -1) {
      endIndex = nextBracket;
    } else if (nextBracket === -1) {
      endIndex = nextDot;
    } else {
      endIndex = Math.min(nextDot, nextBracket);
    }
    if (endIndex > 0) {
      const component = remaining.slice(0, endIndex);
      if (component) {
        components.push(component);
      }
      remaining = remaining.slice(endIndex);
    } else {
      break;
    }
  }

  return components;
}

export function toPathString(pathArray: PathKey[]): string {
  return formatPathKeys(pathArray, true);
}

/**
 * Formats a key array as a path string. Names are escaped with the same rules as
 * normalized paths. With `markers`, a ".." component stands for recursive descent
 * (the form toPathArray produces); without it, every string is a member name.
 */
function formatPathKeys(pathArray: PathKey[], markers: boolean): string {
  if (!pathArray || pathArray.length === 0) {
    return "$";
  }
  let result = "";
  for (let i = 0; i < pathArray.length; i += 1) {
    const component = pathArray[i];
    if (i === 0) {
      result = component === "$" ? "$" : `$[${formatKey(component)}]`;
      continue;
    }
    if (markers && component === "..") {
      result += "..";
      continue;
    }
    if (typeof component === "number") {
      result += `[${component}]`;
      continue;
    }
    if (IDENTIFIER.test(component)) {
      result += result.endsWith("..") ? component : `.${component}`;
    } else {
      result += `[${formatName(component)}]`;
    }
  }
  return result;
}

function formatKey(component: PathKey): string {
  return typeof component === "number" ? String(component) : formatName(component);
}

export function toPointer(path: string | PathKey[]): string {
  const pathArray = typeof path === "string" ? toSimplePathArray(path) : path;
  if (!pathArray || pathArray.length === 0) {
    return "";
  }
  const components: string[] = [];
  // A leading "$" is the root; every other component is a key, including "$" and "..".
  const start = pathArray[0] === "$" ? 1 : 0;
  for (let i = start; i < pathArray.length; i += 1) {
    components.push(escapePointerToken(String(pathArray[i])));
  }
  return components.length ? `/${components.join("/")}` : "";
}

/**
 * Converts a JSON Pointer to a path string. Every reference token becomes a member
 * name, except a token in array index form ("0", "1", "25"; no leading zero),
 * which becomes an index selector, since no document is given to tell the two apart.
 */
export function fromPointer(pointer: string): string {
  return formatPathKeys(fromPointerArray(pointer), false);
}

export function fromPointerArray(pointer: string): PathKey[] {
  if (!pointer || pointer === "") {
    return ["$"];
  }
  if (!isPointer(pointer)) {
    throw new Error(`Invalid JSON Pointer: "${pointer}"`);
  }
  const parts = pointer.split("/").slice(1).map(unescapePointerToken);
  return ["$", ...parts.map((part) => (isCanonicalIndex(part) ? Number(part) : part))];
}

export function isValidPath(path: string): boolean {
  try {
    parsePath(path);
    return true;
  } catch {
    return false;
  }
}

export function normalize(path: string): string {
  const normalized = normalizePath(path);
  return normalized.length === 1 ? normalized[0] : normalized.join(" | ");
}

export function parse(path: string): PathComponent[] {
  const ast = parsePath(path);
  return flattenComponents(ast);
}

export function stringify(components: PathComponent[]): string {
  let result = "";
  for (const component of components) {
    switch (component.type) {
      case "root":
        result = "$";
        break;
      case "recursive":
        result += "..";
        break;
      case "property":
        result += appendProperty(result, String(component.value));
        break;
      case "index":
        result += `[${component.value}]`;
        break;
      case "wildcard":
        result += "[*]";
        break;
      case "slice":
        result += `[${component.value}]`;
        break;
      case "filter":
        result += `[?(${component.value})]`;
        break;
      default:
        throw new Error(`Unsupported component type: ${(component as PathComponent).type}`);
    }
  }
  return result || "$";
}

export function build(segments: Array<string | number>): string {
  const components: PathComponent[] = [{ type: "root", value: "$" }];
  for (const segment of segments) {
    if (segment === "*") {
      components.push({ type: "wildcard", value: "*" });
      continue;
    }
    if (typeof segment === "number") {
      components.push({ type: "index", value: segment });
      continue;
    }
    components.push({ type: "property", value: segment });
  }
  return stringify(components);
}

export function parent(path: string): string | null {
  const components = parse(path);
  if (components.length <= 1) {
    return null;
  }
  return stringify(components.slice(0, -1));
}

export function append(basePath: string, ...segments: string[]): string {
  let result = basePath;
  for (const segment of segments) {
    if (!segment) {
      continue;
    }
    if (segment.startsWith(".") || segment.startsWith("[")) {
      result += segment;
    } else {
      result += `.${segment}`;
    }
  }
  return result;
}

export function isPointer(value: string): boolean {
  if (value === "") {
    return true;
  }
  if (!value.startsWith("/")) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === "~") {
      const next = value[i + 1];
      if (next !== "0" && next !== "1") {
        return false;
      }
    }
  }
  return true;
}

export function equals(path1: string, path2: string): boolean {
  return normalizePath(path1) === normalizePath(path2);
}

export function startsWith(path: string, prefix: string): boolean {
  const pathComponents = parse(path);
  const prefixComponents = parse(prefix);
  if (prefixComponents.length > pathComponents.length) {
    return false;
  }
  return prefixComponents.every((component, index) => matchesComponent(component, pathComponents[index]));
}

export function contains(path: string, segment: string | number): boolean {
  const components = parse(path);
  return components.some((component) => component.value === segment);
}

function appendProperty(current: string, name: string): string {
  if (IDENTIFIER.test(name)) {
    return current.endsWith("..") ? name : `.${name}`;
  }
  return `[${formatName(name)}]`;
}

/** Index of the quote that closes a quoted name starting before `from`, or -1. */
function findClosingQuote(text: string, from: number, quote: string): number {
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === quote) {
      return i;
    }
  }
  return -1;
}

/** Decodes a quoted name with the parser's own string rules. */
function decodeQuotedName(quoted: string, pathString: string): string {
  try {
    const ast = parsePath(`$[${quoted}]`);
    const segment = ast.type === "Path" ? ast.segments[ast.segments.length - 1] : undefined;
    if (segment?.type === "Child" && segment.selector.type === "IdentifierSelector") {
      return segment.selector.name;
    }
  } catch {
    // reported below
  }
  throw new Error(`Invalid path: bad quoted name ${quoted} in "${pathString}"`);
}

function toSimplePathArray(path: string): PathKey[] {
  const ast = parsePath(path);
  if (ast.type === "UnionPath") {
    throw new Error("JSON Pointer conversion does not support unions");
  }
  const segments = ast.segments;
  const pathKeys: PathKey[] = ["$"];
  for (const segment of segments) {
    if (segment.type === "Root" || segment.type === "Current") {
      continue;
    }
    if (segment.type !== "Child") {
      throw new Error("JSON Pointer conversion only supports direct child selectors");
    }
    const selector = segment.selector;
    if (selector.type === "IdentifierSelector") {
      pathKeys.push(selector.name);
      continue;
    }
    if (selector.type === "IndexSelector") {
      pathKeys.push(selector.index);
      continue;
    }
    throw new Error("JSON Pointer conversion does not support wildcards, slices, or filters");
  }
  return pathKeys;
}

function flattenComponents(ast: PathNode): PathComponent[] {
  if (ast.type === "UnionPath") {
    throw new Error("Union paths are not supported by PathUtils.parse");
  }
  const components: PathComponent[] = [{ type: "root", value: "$" }];
  for (const segment of ast.segments) {
    if (segment.type === "Root" || segment.type === "Current") {
      continue;
    }
    if (segment.type === "Recursive") {
      components.push({ type: "recursive", value: ".." });
      if (segment.selector) {
        components.push(mapSelector(segment.selector));
      }
      continue;
    }
    if (segment.type === "Child") {
      components.push(mapSelector(segment.selector));
      continue;
    }
    if (segment.type === "Filter") {
      components.push({ type: "filter", value: segment.expression });
      continue;
    }
    if (segment.type === "Script") {
      components.push({ type: "filter", value: segment.expression });
      continue;
    }
    if (segment.type === "Parent") {
      components.push({ type: "property", value: "^" });
      continue;
    }
    if (segment.type === "PropertyName") {
      components.push({ type: "property", value: "~" });
      continue;
    }
    throw new Error(`Unsupported segment for PathUtils.parse: ${segment.type}`);
  }
  return components;
}

function mapSelector(selector: SelectorNode): PathComponent {
  switch (selector.type) {
    case "IdentifierSelector":
      return { type: "property", value: selector.name };
    case "IndexSelector":
      return { type: "index", value: selector.index };
    case "WildcardSelector":
      return { type: "wildcard", value: "*" };
    case "SliceSelector": {
      const start = selector.start ?? "";
      const end = selector.end ?? "";
      const step = selector.step ?? "";
      const value = [start, end, step].filter((part) => part !== "").join(":");
      return { type: "slice", value };
    }
    case "UnionSelector":
      throw new Error("Union selectors are not supported by PathUtils.parse");
    default: {
      const _exhaustive: never = selector;
      throw new Error(`Unsupported selector for PathUtils.parse: ${String(_exhaustive)}`);
    }
  }
}

function matchesComponent(a: PathComponent, b: PathComponent): boolean {
  return a.type === b.type && a.value === b.value;
}
