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
 *
 * For pinned open-source repositories, test runs and transformation checks, see
 * benchmark/compat (`pnpm bench:compat`).
 */
import { resolve } from "node:path";
import { loadConfig } from "../packages/cli/dist/index.js";
import { measureDetection, TEST_FILES } from "../benchmark/compat/lib/measure.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const dirs = args.filter((a) => a !== "--json");
if (dirs.length === 0) {
  console.error("usage: node scripts/coverage.mjs <dir> [<dir> ...] [--json]");
  process.exit(2);
}

const rows = [];
for (const dir of dirs) {
  const loaded = loadConfig(resolve(dir));
  loaded.exclude.push(...TEST_FILES);
  const { result } = await measureDetection(loaded);
  const { files, parseErrors, throws, identified, ambiguous, coveredThrows, ambiguousThrows, coverage } = result;
  rows.push(
    json
      ? { dir, ...result }
      : { dir, files, parseErrors, throws, identified, ambiguous, coveredThrows, ambiguousThrows, coverage },
  );
}

if (json) console.log(JSON.stringify(rows, null, 2));
else console.table(rows);
