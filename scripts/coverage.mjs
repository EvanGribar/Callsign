#!/usr/bin/env node
/**
 * Detection coverage on a real codebase, for before/after comparisons.
 *
 *   pnpm build && node scripts/coverage.mjs <dir> [<dir> ...] [--json]
 *
 * Scans each directory with Callsign's defaults (tests excluded, nothing written)
 * and counts `throw` statements, identified error locations and ambiguous ones.
 * "Covered" is the share of throw statements that contain an identified location.
 * Rethrows (`throw err` from a catch) and errors thrown from a variable count as
 * not covered (the location is the variable's initializer), so 100% is not expected.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { loadConfig, scanProject } from "../packages/cli/dist/index.js";

// @babel/parser is a dependency of the CLI package, not of the workspace root.
const { parse } = createRequire(new URL("../packages/cli/package.json", import.meta.url))("@babel/parser");

const args = process.argv.slice(2);
const json = args.includes("--json");
const dirs = args.filter((a) => a !== "--json");
if (dirs.length === 0) {
  console.error("usage: node scripts/coverage.mjs <dir> [<dir> ...] [--json]");
  process.exit(2);
}

const TEST_FILES = ["**/*.test.*", "**/*.spec.*", "**/test/**", "**/tests/**", "**/__tests__/**", "**/__mocks__/**", "**/e2e/**"];

/** Start offsets of every `throw` statement and its argument. */
function throwsIn(file, source) {
  const lang = /\.(c|m)?tsx?$/.test(file) ? (file.endsWith("x") ? ["typescript", "jsx"] : ["typescript"]) : ["jsx"];
  const plugins = [...lang, "decorators"];
  const out = [];
  const visit = (node) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "ThrowStatement") out.push({ start: node.start, end: node.end, arg: node.argument });
    for (const key of Object.keys(node)) {
      if (key === "loc" || key === "leadingComments" || key === "trailingComments") continue;
      const v = node[key];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v.type === "string") visit(v);
    }
  };
  try {
    visit(parse(source, { sourceType: "unambiguous", plugins, errorRecovery: true }).program);
  } catch {
    return [];
  }
  return out;
}

const rows = [];
for (const dir of dirs) {
  const root = resolve(dir);
  const loaded = loadConfig(root);
  loaded.exclude.push(...TEST_FILES);
  const scan = await scanProject(loaded);
  let throws = 0;
  let covered = 0;
  let ambiguousThrows = 0;
  for (const f of scan.files) {
    const sites = f.sites;
    const amb = f.ambiguous;
    for (const t of throwsIn(f.file, readFileSync(join(root, f.file), "utf8"))) {
      throws++;
      const line = t.arg?.loc?.start.line;
      if (sites.some((s) => s.start >= t.start && s.end <= t.end)) covered++;
      else if (amb.some((a) => a.line === line && a.column === (t.arg?.loc?.start.column ?? -1) + 1)) ambiguousThrows++;
    }
  }
  rows.push({
    dir,
    files: scan.files.length,
    parseErrors: scan.problems.length,
    throws,
    identified: scan.sites.length,
    ambiguous: scan.ambiguous.length,
    coveredThrows: covered,
    ambiguousThrows,
    coverage: throws ? Math.round((covered / throws) * 1000) / 10 : 0,
  });
}

if (json) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  console.table(rows);
}
