import type { PathKey } from "../evaluator/context.js";

export function toPathString(path: PathKey[]): string {
  if (path.length === 0) {
    return "$";
  }
  const segments = path.map((entry) => {
    if (typeof entry === "number") {
      return `[${entry}]`;
    }
    return `[${formatName(entry)}]`;
  });
  return `$${segments.join("")}`;
}

/** One segment of a normalized path: `[0]` or `['name']`. */
export function formatPathSegment(entry: PathKey): string {
  return typeof entry === "number" ? `[${entry}]` : `[${formatName(entry)}]`;
}

/** One reference token of a JSON Pointer, with its leading `/`. */
export function formatPointerSegment(entry: PathKey): string {
  return "/" + escapePointerToken(String(entry));
}

/**
 * Formats a member name as a single-quoted name selector, escaped as RFC 9535
 * normalized paths require. Every path builder in the library uses this.
 */
export function formatName(value: string): string {
  return `'${escapeName(value)}'`;
}

/** Escapes a member name for use inside a single-quoted name selector (RFC 9535 §2.7). */
export function escapeName(value: string): string {
  let escaped = "";
  for (const char of value) {
    switch (char) {
      case "\\":
        escaped += "\\\\";
        break;
      case "'":
        escaped += "\\'";
        break;
      case "\b":
        escaped += "\\b";
        break;
      case "\f":
        escaped += "\\f";
        break;
      case "\n":
        escaped += "\\n";
        break;
      case "\r":
        escaped += "\\r";
        break;
      case "\t":
        escaped += "\\t";
        break;
      default: {
        const code = char.charCodeAt(0);
        if (code < 0x20) {
          escaped += `\\u${code.toString(16).padStart(4, "0")}`;
        } else {
          escaped += char;
        }
      }
    }
  }
  return escaped;
}

export function toPointer(path: PathKey[]): string {
  if (path.length === 0) {
    return "";
  }
  return (
    "/" +
    path
      .map((entry) => escapePointerToken(String(entry)))
      .join("/")
  );
}

/** Escapes one JSON Pointer reference token (RFC 6901 §3). */
export function escapePointerToken(token: string): string {
  return token.replace(/~/g, "~0").replace(/\//g, "~1");
}

/** Decodes one JSON Pointer reference token (RFC 6901 §4). */
export function unescapePointerToken(token: string): string {
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * True for a token that is an array index in JSON Pointer form (RFC 6901 §4):
 * "0" or digits without a leading zero, within the safe integer range.
 */
export function isCanonicalIndex(token: string): boolean {
  return /^(?:0|[1-9][0-9]*)$/.test(token) && Number(token) <= Number.MAX_SAFE_INTEGER;
}
