/**
 * Detection measurements shared by scripts/coverage.mjs and the compatibility
 * benchmark: how many `throw` statements Callsign identifies, and why the rest
 * are not.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { scanProject } from "../../../packages/cli/dist/index.js";

// @babel/parser is a dependency of the CLI package, not of the workspace root.
const { parse } = createRequire(new URL("../../../packages/cli/package.json", import.meta.url))("@babel/parser");

/** Test and mock files, excluded so only shipped code is measured. */
export const TEST_FILES = ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**", "**/__mocks__/**", "**/e2e/**"];

export function babelPlugins(file) {
  const lang = /\.(c|m)?tsx?$/.test(file) ? (/x$/.test(file) ? ["typescript", "jsx"] : ["typescript"]) : ["jsx"];
  return [...lang, "decorators"];
}

/** Parse like the scanner does. `strict` turns off error recovery, so any syntax error throws. */
export function parseFile(file, source, { strict = false } = {}) {
  return parse(source, { sourceType: "unambiguous", plugins: babelPlugins(file), errorRecovery: !strict });
}

export function walk(node, fn, parent = null) {
  if (!node || typeof node.type !== "string") return;
  fn(node, parent);
  for (const key of Object.keys(node)) {
    if (key === "loc" || key === "leadingComments" || key === "trailingComments" || key === "innerComments") continue;
    const v = node[key];
    if (Array.isArray(v)) for (const c of v) walk(c, fn, node);
    else if (v && typeof v.type === "string") walk(v, fn, node);
  }
}

/** Every `throw` statement: its range and argument. Catch parameters are collected to tell rethrows apart. */
export function throwsIn(file, source) {
  const out = [];
  const catchParams = new Set();
  let program;
  try {
    program = parseFile(file, source).program;
  } catch {
    return [];
  }
  walk(program, (node) => {
    if (node.type === "CatchClause" && node.param?.type === "Identifier") catchParams.add(node.param.name);
    if (node.type === "ThrowStatement") out.push({ start: node.start, end: node.end, arg: node.argument });
  });
  for (const t of out) t.catchParams = catchParams;
  return out;
}

const text = (source, node) => source.slice(node.start, node.end);
const short = (s, n = 60) => (s.length > n ? `${s.slice(0, n - 3)}...` : s).replace(/\s+/g, " ");

/** Short name for a callee: `Foo`, `errors.Foo`, `this.fail`. */
function calleeName(source, callee) {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") return short(text(source, callee), 40);
  return `<${callee.type}>`;
}

/**
 * Why a throw was not covered, as a stable category plus a detail used to
 * group examples (the constructor or function name, when there is one).
 */
export function classifyThrow(source, t) {
  let arg = t.arg;
  while (arg && (arg.type === "TSAsExpression" || arg.type === "TSNonNullExpression" || arg.type === "ParenthesizedExpression" || arg.type === "TSSatisfiesExpression")) {
    arg = arg.expression;
  }
  if (!arg) return { category: "other", detail: "" };
  switch (arg.type) {
    case "Identifier":
      return t.catchParams.has(arg.name) ? { category: "rethrow", detail: "" } : { category: "thrown-variable", detail: "" };
    case "MemberExpression":
    case "OptionalMemberExpression":
      return { category: "thrown-variable", detail: "" };
    case "NewExpression":
      return { category: "unrecognized-constructor", detail: calleeName(source, arg.callee) };
    case "CallExpression":
    case "OptionalCallExpression":
      return { category: "unrecognized-call", detail: calleeName(source, arg.callee) };
    case "StringLiteral":
    case "TemplateLiteral":
    case "NumericLiteral":
    case "ObjectExpression":
    case "BinaryExpression":
      return { category: "non-error-value", detail: "" };
    case "AwaitExpression":
      return { category: "thrown-variable", detail: "" };
    default:
      return { category: "other", detail: arg.type };
  }
}

/** Ambiguous reasons with names and paths replaced, so the same cause groups together. */
export function normalizeReason(reason) {
  return reason.replace(/`[^`]*`/g, "`…`").replace(/"[^"]*"/g, '"…"').replace(/: .*$/, "");
}

function top(map, n) {
  return [...map.entries()]
    .sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))
    .slice(0, n)
    .map(([key, v]) => ({ key, count: v.count, example: v.example }));
}

function bump(map, key, example) {
  const v = map.get(key) ?? { count: 0, example };
  v.count++;
  map.set(key, v);
}

/**
 * Scan `loaded` (nothing written) and measure detection.
 * Returns counts, coverage, scan time and the top reasons throws were not covered.
 */
export async function measureDetection(loaded, { examples = 8 } = {}) {
  const t0 = performance.now();
  const scan = await scanProject(loaded);
  const scanMs = performance.now() - t0;

  let throws = 0;
  let covered = 0;
  let ambiguousThrows = 0;
  let lines = 0;
  const categories = {};
  const detail = new Map();
  for (const f of scan.files) {
    const source = readFileSync(join(loaded.root, f.file), "utf8");
    lines += source.split("\n").length;
    for (const t of throwsIn(f.file, source)) {
      throws++;
      const line = t.arg?.loc?.start.line;
      if (f.sites.some((s) => s.start >= t.start && s.end <= t.end)) {
        covered++;
        continue;
      }
      const where = `${f.file}:${t.arg?.loc?.start.line ?? "?"}`;
      if (f.ambiguous.some((a) => a.line === line && a.column === (t.arg?.loc?.start.column ?? -1) + 1)) {
        ambiguousThrows++;
        categories.ambiguous = (categories.ambiguous ?? 0) + 1;
        continue;
      }
      const c = classifyThrow(source, t);
      categories[c.category] = (categories[c.category] ?? 0) + 1;
      if (c.detail) bump(detail, `${c.category}: ${c.detail}`, where);
    }
  }
  const reasons = new Map();
  for (const a of scan.ambiguous) bump(reasons, normalizeReason(a.reason), `${a.file}:${a.line} ${a.expression}`);

  return {
    scan,
    scanMs,
    result: {
      files: scan.files.length,
      lines,
      parseErrors: scan.problems.length,
      throws,
      identified: scan.sites.length,
      ambiguous: scan.ambiguous.length,
      coveredThrows: covered,
      ambiguousThrows,
      coverage: throws ? Math.round((covered / throws) * 1000) / 10 : 0,
      uncoveredThrows: Object.fromEntries(Object.entries(categories).sort((a, b) => b[1] - a[1])),
      topUnrecognized: top(detail, examples),
      topAmbiguousReasons: top(reasons, examples),
    },
  };
}
