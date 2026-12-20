#!/usr/bin/env node
// Deterministic PR / branch change projection for Callsign (adapted from GitHub Next Projections).
// Summarizes changed files by area, risk classification, contract/surface signals, and required
// verification commands — with zero AI calls, zero network calls, and zero extra dependencies.
//
// Usage:
//   node scripts/project-changes.mjs [--base <ref>] [--include-untracked] [--json] [--markdown]
//   node scripts/project-changes.mjs --files path/a,path/b [--json]
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const CRITICAL_RULES = [
  {
    id: "security-boundary",
    label: "Security boundary",
    match: (f) =>
      f === "packages/cli/src/boundary.ts" ||
      f === "packages/cli/test/security.test.ts" ||
      f.startsWith("action/") ||
      f === "action.yml" ||
      f.startsWith(".github/workflows/") ||
      f === "scripts/check-workflows.mjs" ||
      f === "scripts/check-plugins.mjs" ||
      f === "scripts/check-agent-docs.mjs" ||
      f === "scripts/skill-compat.mjs",
  },
  {
    id: "registry-schema",
    label: "Registry integrity / schema",
    match: (f) =>
      f === "packages/cli/src/registry.ts" ||
      f === "packages/cli/test/integrity.test.ts" ||
      f.startsWith("spec/schemas/") ||
      f.startsWith("compat/"),
  },
  {
    id: "identity-generation",
    label: "Identity generation",
    match: (f) => f === "packages/cli/src/ids.ts" || f === "packages/cli/src/generate.ts",
  },
  {
    id: "release-infra",
    label: "Release infrastructure",
    match: (f) =>
      f === ".github/workflows/release.yml" ||
      f === ".github/workflows/release-please.yml" ||
      f === "scripts/pack-release.mjs" ||
      f === "scripts/pinned-release.mjs",
  },
];

const AREA_RULES = [
  { id: "cli", label: "CLI (`packages/cli`)", match: (f) => f.startsWith("packages/cli/") },
  { id: "runtime", label: "Runtime (`packages/runtime`)", match: (f) => f.startsWith("packages/runtime/") },
  { id: "runtimes", label: "Native runtimes (`runtimes/`)", match: (f) => f.startsWith("runtimes/") },
  {
    id: "skills-plugins",
    label: "Skills & plugins",
    match: (f) =>
      f.startsWith("skills/") ||
      f.startsWith("plugins/") ||
      f === "docs/agents.md" ||
      f === "packages/cli/src/agents-snippet.ts",
  },
  {
    id: "workflows-action",
    label: "Workflows & Action",
    match: (f) => f.startsWith(".github/") || f.startsWith("action/") || f === "action.yml",
  },
  { id: "spec-compat", label: "Spec & compatibility", match: (f) => f.startsWith("spec/") || f.startsWith("compat/") },
  { id: "benchmarks", label: "Benchmarks", match: (f) => f.startsWith("benchmark/") },
  { id: "scripts", label: "Scripts", match: (f) => f.startsWith("scripts/") },
  {
    id: "docs",
    label: "Docs & agent instructions",
    match: (f) =>
      f.startsWith("docs/") ||
      f === "AGENTS.md" ||
      f === "CLAUDE.md" ||
      f === "README.md" ||
      f === "RELEASING.md" ||
      f === "SECURITY.md",
  },
];

const SURFACE_SIGNALS = [
  {
    label: "Package manifest or lockfile",
    match: (f) => f === "package.json" || f === "pnpm-lock.yaml" || /^packages\/[^/]+\/package\.json$/.test(f),
  },
  {
    label: "JSON schema / conformance",
    match: (f) => f.startsWith("spec/schemas/") || f.startsWith("spec/conformance/"),
  },
  {
    label: "Agent docs / plugin sync surface",
    match: (f) =>
      f.startsWith("skills/") ||
      f.startsWith("plugins/") ||
      f === "docs/agents.md" ||
      f === "packages/cli/src/agents-snippet.ts",
  },
  {
    label: "GitHub Actions / workflow security",
    match: (f) => f.startsWith(".github/workflows/") || f === "action.yml",
  },
  { label: "Public runtime exports", match: (f) => f.startsWith("packages/runtime/src/") },
  { label: "CLI command surface", match: (f) => f.startsWith("packages/cli/src/") },
];

const LOW_ONLY_PREFIXES = [
  "docs/",
  ".github/ISSUE_TEMPLATE/",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
];

function normalizePath(p) {
  return p.trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

function isLowRiskFile(f) {
  if (f === "docs/agents.md") return false; // synced with skill/CLI snippet
  return (
    LOW_ONLY_PREFIXES.some((prefix) => f === prefix || f.startsWith(prefix)) ||
    f.endsWith(".test.ts") ||
    f.endsWith(".test.mjs")
  );
}

/**
 * Pure deterministic projection over a list of repository-relative file paths.
 */
export function projectChanges(rawFiles, options = {}) {
  const files = [...new Set(rawFiles.map(normalizePath).filter(Boolean))].sort();
  const base = options.base ?? null;

  const criticalHits = CRITICAL_RULES.map((rule) => ({
    id: rule.id,
    label: rule.label,
    files: files.filter(rule.match),
  })).filter((r) => r.files.length > 0);

  const areas = AREA_RULES.map((rule) => ({
    id: rule.id,
    label: rule.label,
    files: files.filter(rule.match),
  })).filter((r) => r.files.length > 0);

  const surfaceSignals = SURFACE_SIGNALS.filter((s) => files.some(s.match)).map((s) => s.label);

  let risk = "routine";
  if (files.length === 0) risk = "none";
  else if (criticalHits.length > 0) risk = "critical";
  else if (files.every(isLowRiskFile)) risk = "low";

  const commands = new Set();
  if (files.length > 0) commands.add("pnpm verify");
  if (
    files.some(
      (f) =>
        f.startsWith("packages/runtime/") ||
        f.startsWith("packages/cli/src/registry.ts") ||
        f.startsWith("packages/cli/src/generate.ts") ||
        f.startsWith("packages/cli/src/check.ts") ||
        f === "package.json",
    )
  ) {
    commands.add("pnpm verify:full");
  }
  if (files.some((f) => f.startsWith("packages/runtime/"))) commands.add("pnpm bench:runtime:check");
  if (files.some((f) => f.startsWith("packages/cli/"))) commands.add("pnpm bench:maintenance:check");
  if (
    files.some(
      (f) =>
        f.startsWith("skills/") ||
        f.startsWith("plugins/") ||
        f === "docs/agents.md" ||
        f === "packages/cli/src/agents-snippet.ts",
    )
  ) {
    commands.add("pnpm skills:check");
  }
  if (files.some((f) => f.startsWith(".github/workflows/") || f === "action.yml")) {
    commands.add("node scripts/check-workflows.mjs");
  }
  if (files.some((f) => f.startsWith("scripts/"))) commands.add('node --test "scripts/test/*.test.mjs"');
  if (files.some((f) => f.startsWith("runtimes/"))) commands.add("Run affected language tests from runtimes/AGENTS.md");

  return {
    base,
    fileCount: files.length,
    risk,
    criticalHits,
    areas,
    surfaceSignals,
    recommendedVerification: [...commands],
    files,
  };
}

export function formatMarkdown(p) {
  const lines = [
    `## Change Projection${p.base ? ` (vs \`${p.base}\`)` : ""}`,
    "",
    `- **Files changed:** ${p.fileCount}`,
    `- **Risk classification:** \`${p.risk}\`${p.risk === "critical" ? " (extra review required)" : ""}`,
  ];
  if (p.criticalHits.length > 0) {
    lines.push("", "### Critical paths touched");
    for (const hit of p.criticalHits) lines.push(`- **${hit.label}:** ${hit.files.map((f) => `\`${f}\``).join(", ")}`);
  }
  if (p.areas.length > 0) {
    lines.push("", "### Touched areas");
    for (const area of p.areas) lines.push(`- ${area.label}: ${area.files.length} file(s)`);
  }
  if (p.surfaceSignals.length > 0) {
    lines.push("", "### Surface & contract signals");
    for (const sig of p.surfaceSignals) lines.push(`- ${sig}`);
  }
  if (p.recommendedVerification.length > 0) {
    lines.push("", "### Recommended verification");
    for (const cmd of p.recommendedVerification) lines.push(`- ${cmd.startsWith("Run ") ? cmd : `\`${cmd}\``}`);
  }
  return lines.join("\n") + "\n";
}

function getGitChangedFiles(base, includeUntracked = false) {
  // Never interpolate user-supplied refs into a shell; always use execFileSync with argv.
  const out = new Set();
  if (base) {
    if (base.startsWith("-")) throw new Error(`Invalid --base ref: ${base}`);
    const diff = execFileSync("git", ["diff", "--name-only", `${base}...HEAD`], { encoding: "utf8" });
    for (const line of diff.split(/\r?\n/)) if (line.trim()) out.add(line.trim());
    // Include tracked working-tree modifications without pulling in unrelated untracked scratch dirs.
    const wt = execFileSync("git", ["diff", "--name-only"], { encoding: "utf8" });
    for (const line of wt.split(/\r?\n/)) if (line.trim()) out.add(line.trim());
  }
  if (!base || includeUntracked) {
    const status = execFileSync("git", ["status", "--porcelain=v1", "-uall"], { encoding: "utf8" });
    for (const line of status.split(/\r?\n/)) {
      if (line.length < 4) continue;
      if (!includeUntracked && line.startsWith("?? ")) continue;
      const entry = line.slice(3).trim();
      const renamed = entry.includes(" -> ") ? entry.split(" -> ").pop() : entry;
      if (renamed) out.add(renamed);
    }
  }
  return [...out];
}

function parseArgs(argv) {
  const opts = { base: null, json: false, files: null, includeUntracked: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") opts.json = true;
    else if (a === "--markdown") opts.json = false;
    else if (a === "--include-untracked") opts.includeUntracked = true;
    else if (a === "--base" && argv[i + 1]) opts.base = argv[++i];
    else if (a === "--files" && argv[i + 1])
      opts.files = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (a === "-h" || a === "--help") {
      console.log(
        "Usage: node scripts/project-changes.mjs [--base <ref>] [--include-untracked] [--files a,b] [--json|--markdown]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  return opts;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const opts = parseArgs(process.argv.slice(2));
  const files = opts.files ?? getGitChangedFiles(opts.base, opts.includeUntracked);
  const projection = projectChanges(files, { base: opts.base });
  if (opts.json) console.log(JSON.stringify(projection, null, 2));
  else process.stdout.write(formatMarkdown(projection));
}
