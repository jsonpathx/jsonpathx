/**
 * I-Regexp (RFC 9485) support for the `match()` and `search()` functions.
 *
 * A pattern is accepted only if it is valid I-Regexp. It is then translated to an
 * equivalent ECMAScript regular expression (RFC 9485, section 5.3). Patterns are also
 * refused when a quantified group contains a quantifier (for example `(a+)+`), and the
 * tested string is limited to MAX_IREGEXP_INPUT UTF-16 code units. A refused pattern or
 * an over-long string makes the function return false.
 */

export const MAX_IREGEXP_INPUT = 65536;

const MAX_CACHE_ENTRIES = 1000;

type Compiled = { full: RegExp; search: RegExp };

const cache = new Map<string, Compiled | null>();

class IRegexpError extends Error {}

const categoryPattern = /^(?:L[lmotu]?|M[cen]?|N[dlo]?|P[c-fios]?|Z[lps]?|S[ckmo]?|C[cfno]?)$/;

// Characters that need a backslash to stand for themselves in an ECMAScript `u` pattern.
const jsSyntaxCharacters = new Set(["^", "$", "\\", ".", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|", "/"]);

// SingleCharEsc (RFC 9485): \( \) \* \+ \- \. \? \[ \\ \] \^ \n \r \t \{ \| \}
const singleCharEscapes = new Set(["(", ")", "*", "+", "-", ".", "?", "[", "\\", "]", "^", "n", "r", "t", "{", "|", "}"]);

type Node = { source: string; hasQuantifier: boolean; isGroup: boolean };

class IRegexpParser {
  private readonly chars: string[];
  private index = 0;

  constructor(pattern: string) {
    this.chars = Array.from(pattern);
  }

  parse(): string {
    const node = this.parseAlternation();
    if (this.index !== this.chars.length) {
      throw new IRegexpError("unexpected character");
    }
    return node.source;
  }

  private peek(): string | undefined {
    return this.chars[this.index];
  }

  private parseAlternation(): Node {
    const branches: Node[] = [this.parseBranch()];
    while (this.peek() === "|") {
      this.index += 1;
      branches.push(this.parseBranch());
    }
    return {
      source: branches.map((branch) => branch.source).join("|"),
      hasQuantifier: branches.some((branch) => branch.hasQuantifier),
      isGroup: false
    };
  }

  private parseBranch(): Node {
    let source = "";
    let hasQuantifier = false;
    for (;;) {
      const char = this.peek();
      if (char === undefined || char === "|" || char === ")") {
        break;
      }
      const piece = this.parsePiece();
      source += piece.source;
      hasQuantifier ||= piece.hasQuantifier;
    }
    return { source, hasQuantifier, isGroup: false };
  }

  private parsePiece(): Node {
    const atom = this.parseAtom();
    const quantifier = this.parseQuantifier();
    if (quantifier === null) {
      return atom;
    }
    if (atom.isGroup && atom.hasQuantifier) {
      throw new IRegexpError("a quantified group must not contain a quantifier");
    }
    return { source: atom.source + quantifier, hasQuantifier: true, isGroup: false };
  }

  private parseQuantifier(): string | null {
    const char = this.peek();
    if (char === "*" || char === "+" || char === "?") {
      this.index += 1;
      return char;
    }
    if (char !== "{") {
      return null;
    }
    this.index += 1;
    const min = this.parseDigits();
    if (min === null) {
      throw new IRegexpError("invalid range quantifier");
    }
    let result = `{${min}`;
    if (this.peek() === ",") {
      this.index += 1;
      result += ",";
      const max = this.parseDigits();
      if (max !== null) {
        if (Number(max) < Number(min)) {
          throw new IRegexpError("range quantifier out of order");
        }
        result += max;
      }
    }
    if (this.peek() !== "}") {
      throw new IRegexpError("invalid range quantifier");
    }
    this.index += 1;
    return `${result}}`;
  }

  private parseDigits(): string | null {
    let digits = "";
    for (let char = this.peek(); char !== undefined && char >= "0" && char <= "9"; char = this.peek()) {
      digits += char;
      this.index += 1;
    }
    return digits === "" ? null : digits;
  }

  private parseAtom(): Node {
    const char = this.peek();
    if (char === undefined) {
      throw new IRegexpError("unexpected end of pattern");
    }
    if (char === "(") {
      this.index += 1;
      const inner = this.parseAlternation();
      if (this.peek() !== ")") {
        throw new IRegexpError("unclosed group");
      }
      this.index += 1;
      return { source: `(?:${inner.source})`, hasQuantifier: inner.hasQuantifier, isGroup: true };
    }
    if (char === ".") {
      this.index += 1;
      return { source: "[^\\n\\r]", hasQuantifier: false, isGroup: false };
    }
    if (char === "[") {
      return { source: this.parseClass(), hasQuantifier: false, isGroup: false };
    }
    if (char === "\\") {
      return { source: this.parseEscape(false), hasQuantifier: false, isGroup: false };
    }
    if (!isNormalChar(char)) {
      throw new IRegexpError("unexpected character");
    }
    this.index += 1;
    return { source: literal(char), hasQuantifier: false, isGroup: false };
  }

  // Parses an escape starting at a backslash. Returns ECMAScript source.
  private parseEscape(inClass: boolean): string {
    this.index += 1;
    const char = this.peek();
    if (char === undefined) {
      throw new IRegexpError("unexpected end of pattern");
    }
    if (char === "p" || char === "P") {
      this.index += 1;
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
      return `\\${char}{${name}}`;
    }
    if (!singleCharEscapes.has(char)) {
      throw new IRegexpError("invalid escape");
    }
    this.index += 1;
    if (char === "n" || char === "r" || char === "t") {
      return `\\${char}`;
    }
    if (char === "-") {
      return inClass ? "\\-" : "-";
    }
    return `\\${char}`;
  }

  private parseClass(): string {
    this.index += 1;
    let source = "[";
    if (this.peek() === "^") {
      this.index += 1;
      source += "^";
    }
    let items = 0;
    if (this.peek() === "-") {
      this.index += 1;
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
        source += "\\-";
        items += 1;
        continue;
      }
      if (char === "\\" && (this.chars[this.index + 1] === "p" || this.chars[this.index + 1] === "P")) {
        source += this.parseEscape(true);
        items += 1;
        continue;
      }
      const low = this.parseClassChar();
      if (this.peek() === "-" && this.chars[this.index + 1] !== "]" && this.chars[this.index + 1] !== undefined) {
        this.index += 1;
        if (this.peek() === "\\" && (this.chars[this.index + 1] === "p" || this.chars[this.index + 1] === "P")) {
          throw new IRegexpError("invalid character class range");
        }
        const high = this.parseClassChar();
        if ((low.codePoint ?? 0) > (high.codePoint ?? 0)) {
          throw new IRegexpError("character class range out of order");
        }
        source += `${low.source}-${high.source}`;
      } else {
        source += low.source;
      }
      items += 1;
    }
    if (items === 0) {
      throw new IRegexpError("empty character class");
    }
    this.index += 1;
    return `${source}]`;
  }

  private parseClassChar(): { source: string; codePoint: number } {
    const char = this.peek();
    if (char === undefined) {
      throw new IRegexpError("unclosed character class");
    }
    if (char === "\\") {
      const escaped = this.chars[this.index + 1];
      const source = this.parseEscape(true);
      const value = escaped === "n" ? "\n" : escaped === "r" ? "\r" : escaped === "t" ? "\t" : (escaped ?? "");
      return { source, codePoint: value.codePointAt(0) ?? 0 };
    }
    if (char === "[" || char === "]" || char === "-" || isSurrogate(char)) {
      throw new IRegexpError("invalid character in class");
    }
    this.index += 1;
    return { source: classLiteral(char), codePoint: char.codePointAt(0) ?? 0 };
  }
}

function isSurrogate(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code >= 0xd800 && code <= 0xdfff;
}

// NormalChar (RFC 9485): every character except . * + ? ( ) [ \ ] { | } and surrogates.
function isNormalChar(char: string): boolean {
  if (isSurrogate(char)) {
    return false;
  }
  return !"()*+.?[\\]{|}".includes(char);
}

function literal(char: string): string {
  return jsSyntaxCharacters.has(char) ? `\\${char}` : char;
}

function classLiteral(char: string): string {
  return jsSyntaxCharacters.has(char) || char === "-" ? `\\${char}` : char;
}

function compile(pattern: string): Compiled | null {
  const cached = cache.get(pattern);
  if (cached !== undefined) {
    return cached;
  }
  let compiled: Compiled | null;
  try {
    const source = new IRegexpParser(pattern).parse();
    compiled = { full: new RegExp(`^(?:${source})$`, "u"), search: new RegExp(source, "u") };
  } catch {
    compiled = null;
  }
  if (cache.size >= MAX_CACHE_ENTRIES) {
    cache.clear();
  }
  cache.set(pattern, compiled);
  return compiled;
}

/** True when `pattern` is accepted (valid I-Regexp and within the nesting rule). */
export function isAcceptedIRegexp(pattern: string): boolean {
  return compile(pattern) !== null;
}

/** RFC 9535 match(): the whole string matches the pattern. */
export function iregexpMatch(value: unknown, pattern: unknown): boolean {
  if (typeof value !== "string" || typeof pattern !== "string" || value.length > MAX_IREGEXP_INPUT) {
    return false;
  }
  const compiled = compile(pattern);
  return compiled !== null && compiled.full.test(value);
}

/** RFC 9535 search(): some substring matches the pattern. */
export function iregexpSearch(value: unknown, pattern: unknown): boolean {
  if (typeof value !== "string" || typeof pattern !== "string" || value.length > MAX_IREGEXP_INPUT) {
    return false;
  }
  const compiled = compile(pattern);
  return compiled !== null && compiled.search.test(value);
}
