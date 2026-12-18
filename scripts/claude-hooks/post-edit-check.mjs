#!/usr/bin/env node
// Cross-platform Claude Code PostToolUse hook for fast, deterministic repo checks.
// Reads tool payload JSON from stdin and runs only the check relevant to the edited file.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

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

const rel = relative(root, resolve(root, filePath)).replace(/\\/g, "/");
const checks = [];

if (
  rel === "docs/agents.md" ||
  rel === "packages/cli/src/agents-snippet.ts" ||
  rel.startsWith("skills/")
) {
  checks.push(["scripts/check-agent-docs.mjs"]);
}

if (rel.startsWith(".github/workflows/") || rel === "action.yml") {
  checks.push(["scripts/check-workflows.mjs"]);
}

if (checks.length === 0) process.exit(0);

let failed = false;
for (const [script] of checks) {
  try {
    execFileSync(process.execPath, [join(root, script)], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    failed = true;
    const out = `${err.stdout?.toString() ?? ""}${err.stderr?.toString() ?? ""}`.trim();
    console.error(`[hook] ${script} failed after editing ${rel}:\n${out}`);
  }
}

if (failed) process.exit(2);
