import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

export function readPackageJson(root: string): PackageJson | null {
  const path = join(root, "package.json");
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as PackageJson;
  } catch {
    return null;
  }
}

/**
 * The project root and its parents up to the git repository root, so a package
 * inside a monorepo sees the repository's CI and agent instructions.
 */
export function upToRepoRoot(root: string): string[] {
  const dirs = [root];
  for (let dir = root; !existsSync(join(dir, ".git")); ) {
    const parent = dirname(dir);
    if (parent === dir) return [root]; // not in a git repository
    dirs.push(parent);
    dir = parent;
  }
  return dirs;
}

export interface PackageManager {
  name: "npm" | "pnpm" | "yarn" | "bun";
  /** How to run the project's own local `callsign`, never a bare `npx callsign`. */
  runner: string;
}

const LOCKFILES: [string, PackageManager][] = [
  ["pnpm-lock.yaml", { name: "pnpm", runner: "pnpm exec callsign" }],
  ["yarn.lock", { name: "yarn", runner: "yarn callsign" }],
  ["bun.lock", { name: "bun", runner: "bun run callsign" }],
  ["bun.lockb", { name: "bun", runner: "bun run callsign" }],
  ["package-lock.json", { name: "npm", runner: "npx --no -- callsign" }],
];

/** Detect the package manager (for JS) and the local CLI runner (for JS, Python, Go, etc.). */
export function detectCliRunner(root: string): { packageManager: PackageManager["name"] | null; runner: string } {
  for (const dir of upToRepoRoot(root)) {
    for (const [file, pm] of LOCKFILES) if (existsSync(join(dir, file))) return { packageManager: pm.name, runner: pm.runner };
  }
  if (existsSync(join(root, "package.json"))) return { packageManager: "npm", runner: "npx --no -- callsign" };
  if (existsSync(join(root, ".callsign", "cli", "callsign.js"))) return { packageManager: null, runner: "node .callsign/cli/callsign.js" };
  if (existsSync(join(root, ".callsign", "cli", "package.json"))) {
    const devBin = ".callsign/cli/node_modules/@callsign-dev/cli/dist/bin.js";
    const legacyBin = ".callsign/cli/node_modules/@callsign/cli/dist/bin.js";
    return { packageManager: null, runner: `node ${existsSync(join(root, devBin)) || !existsSync(join(root, legacyBin)) ? devBin : legacyBin}` };
  }
  return { packageManager: null, runner: "callsign" };
}

/** Format a human-facing Callsign CLI command using the detected local runner. */
export function formatCliCommand(runner: string, args: string): string {
  const trimmed = args.trim();
  return trimmed ? `${runner} ${trimmed}` : runner;
}

/** Format a machine-readable (`--json`) Callsign CLI command using the detected local runner. */
export function formatCliJsonCommand(runner: string, args: string): string {
  return `${formatCliCommand(runner, args)} --json`;
}

/** Read a project name from package.json, pyproject.toml, or go.mod to derive a default namespace. */
export function suggestProjectName(root: string): string | null {
  const pkg = readPackageJson(root);
  if (pkg?.name) return pkg.name;
  const pyproject = join(root, "pyproject.toml");
  if (existsSync(pyproject)) {
    try {
      const text = readFileSync(pyproject, "utf8");
      const section = /^\[(?:project|tool\.poetry)\][ \t]*\r?$([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(text)?.[1] ?? "";
      const name = /^\s*name\s*=\s*["']([^"']+)["']/m.exec(section)?.[1];
      if (name) return name;
    } catch {}
  }
  const gomod = join(root, "go.mod");
  if (existsSync(gomod)) {
    try {
      const mod = /^\s*module\s+(\S+)/m.exec(readFileSync(gomod, "utf8"))?.[1];
      if (mod) {
        const parts = mod.replace(/^["']|["']$/g, "").split("/").filter(Boolean);
        const last = parts.at(-1);
        const seg = last && /^v\d+$/.test(last) ? parts.at(-2) : last;
        if (seg) return seg;
      }
    } catch {}
  }
  return null;
}

/** A valid namespace from a package name (`@acme/billing-api` -> `BILLINGAPI`), or null. */
export function suggestNamespace(packageName: string | null | undefined): string | null {
  const base = (packageName ?? "").replace(/^@[^/]+\//, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const ns = base.replace(/^[0-9]+/, "").slice(0, 10);
  return ns.length >= 2 ? ns : null;
}
