// Run by max-work.test.ts in a child process with a capped heap:
//   node --max-old-space-size=512 --import tsx max-work-fan-out.fixture.ts <case> <mode>
// Prints one JSON line: { option, ms } for a limit error, or { error } / { result }.
import { JSONPath, JSONPathLimitError } from "../../src/index.js";

const union = (entry: string, count: number) => `[${Array(count).fill(entry).join(",")}]`;

const cases: Record<string, () => { path: string; json: unknown }> = {
  // Three 400-entry unions: 400^3 = 64 million nodes if built.
  "index-unions": () => {
    const u = union("0", 400);
    return { path: `$[?count(@${u}${u}${u}) > 0]`, json: [[[[1]]]] };
  },
  // Two 2,000-entry wildcard unions over 3,000 arrays of 10.
  "wildcard-unions": () => {
    const w = union("*", 2000);
    return {
      path: `$[?count(@${w}${w}) > 0]`,
      json: { x: Array.from({ length: 3000 }, () => Array.from({ length: 10 }, (_, j) => j)) }
    };
  },
  // `..` followed by a 2,000-entry wildcard union over 30,000 small arrays.
  "descendant-union": () => {
    const w = union("*", 2000);
    return { path: `$[?count(@..${w}) > 0]`, json: { x: Array.from({ length: 30000 }, (_, i) => [i, i, i]) } };
  }
};

const [name, mode, maxWorkArg] = process.argv.slice(2);
const make = cases[name as string];
if (!make) {
  throw new Error(`unknown case ${name}`);
}
const { path, json } = make();
const start = performance.now();
try {
  const result = JSONPath({
    path,
    json,
    ...(mode === "rfc" ? { filterMode: "rfc" as const } : {}),
    ...(maxWorkArg ? { maxWork: Number(maxWorkArg) } : {})
  });
  console.log(JSON.stringify({ result: Array.isArray(result) ? result.length : result }));
} catch (error) {
  const ms = Math.round(performance.now() - start);
  if (error instanceof JSONPathLimitError) {
    console.log(JSON.stringify({ option: error.option, limit: error.limit, ms }));
  } else {
    console.log(JSON.stringify({ error: String(error), ms }));
  }
}
