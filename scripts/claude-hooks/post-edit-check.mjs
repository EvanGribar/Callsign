#!/usr/bin/env node
// Cross-platform Claude Code PostToolUse hook for fast, deterministic repo checks.
// Reads tool payload JSON from stdin and runs only the checks relevant to the edited file.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { normalizeRepoPath, runChecks, selectChecksForPaths } from "../hook-checks.mjs";

const root = resolve(import.meta.dirname, "../..");

let raw = "";
try {
  raw = readFileSync(0, "utf8");
} catch {
  process.exit(0);
}
if (!raw.trim()) process.exit(0);

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

const filePath = payload?.tool_input?.file_path ?? payload?.tool_input?.path ?? "";
if (!filePath || typeof filePath !== "string") process.exit(0);

const rel = normalizeRepoPath(filePath, root);
const checks = selectChecksForPaths([rel]);
if (checks.length === 0) process.exit(0);

const results = runChecks(checks, { root });
const failures = results.filter((r) => !r.ok);

if (failures.length > 0) {
  for (const failure of failures) {
    console.error(`[hook] ${failure.check.label} failed after editing ${rel}:\n${failure.output}`);
  }
  process.exit(2);
}
