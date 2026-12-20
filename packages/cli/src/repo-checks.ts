import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { AGENTS_SNIPPET } from "./agents-snippet.js";
import { CiCoverage, isDirectory, readTextFile, type CiProject } from "./ci-coverage.js";
import { toPosix } from "./util.js";
import { findWorkspace } from "./workspaces.js";

export type DoctorStatus = "pass" | "warn" | "fail" | "skip";

export type DoctorCheckId = "config" | "workspace" | "cli" | "runtime" | "check" | "ambiguous" | "ci" | "agents" | "monitoring" | "framework" | "exposure";

export interface DoctorFix {
  action:
    | "create-config"
    | "choose-namespace"
    | "fix-config"
    | "install-cli"
    | "install-runtime"
    | "match-versions"
    | "generate"
    | "prune-baseline"
    | "fix-check-issues"
    | "choose-enforcement"
    | "add-ci-check"
    | "add-agent-instructions"
    | "add-monitoring-helper"
    | "add-framework-adapter";
  /** The Callsign command that applies the fix, or null when a file has to be edited first. */
  command: string | null;
  /** True when running `command` alone fixes it; `doctor --fix` applies only these. */
  autoFixable: boolean;
  instructions: string;
  /**
   * A page that explains the fix in more depth: an https URL pinned to the release that is
   * running, so it exists for people and agents who have only the installed package, not a clone.
   * `instructions` is complete without it.
   */
  docs?: string | null;
}

export interface DoctorCheck {
  id: DoctorCheckId;
  status: DoctorStatus;
  /** One line, e.g. "Registry in sync with the source". */
  message: string;
  /** Extra lines: file names, counts, versions. */
  details: string[];
  fix: DoctorFix | null;
}

export interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

export const REPO_URL = "https://github.com/EvanGribar/Callsign";

/** A documentation page as it was at `version`, readable without a checkout of the repository. */
export function docsUrl(version: string, page: string): string {
  return `${REPO_URL}/blob/v${version}/docs/${page}`;
}

export const AGENTS_HEADING = /^## Error codes \(Callsign\)\s*$/m;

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

/** `file` in `dir`, as a path relative to the project root. */
function shown(root: string, dir: string, file: string): string {
  return toPosix(relative(root, join(dir, file)));
}

/** CI config files at well-known paths: relative to the project root, and the directory (a repository level) each belongs to. */
function ciFiles(root: string): { file: string; dir: string }[] {
  const files: { file: string; dir: string }[] = [];
  for (const dir of upToRepoRoot(root)) {
    const workflows = join(dir, ".github", "workflows");
    if (isDirectory(workflows)) {
      for (const f of readdirSync(workflows)) if (/\.ya?ml$/.test(f)) files.push({ file: shown(root, dir, `.github/workflows/${f}`), dir });
    }
    for (const f of [".gitlab-ci.yml", ".circleci/config.yml", "azure-pipelines.yml", "bitbucket-pipelines.yml", "Jenkinsfile", ".buildkite/pipeline.yml"]) {
      if (existsSync(join(dir, f))) files.push({ file: shown(root, dir, f), dir });
    }
  }
  return files;
}

/** The project's package.json scripts, and the workspace root's when the project is a package below it. */
function ciProject(root: string, pkg: PackageJson | null): CiProject {
  const ws = findWorkspace(root);
  const rootPkg = ws && ws.root !== resolve(root) ? readPackageJson(ws.root) : null;
  return {
    root,
    name: pkg?.name ?? null,
    own: pkg?.scripts ? { base: root, scripts: pkg.scripts } : null,
    workspaceRoot: ws && rootPkg?.scripts ? { base: ws.root, scripts: rootPkg.scripts } : null,
  };
}

export function checkCi(root: string, pkg: PackageJson | null): DoctorCheck {
  const files = ciFiles(root);
  const project = ciProject(root, pkg);
  const found = files.filter(({ file, dir }) => {
    const text = readTextFile(join(root, file), (p) => readFileSync(p, "utf8"));
    return text !== null && new CiCoverage(dir, project).runsCheck(text);
  });
  if (found.length > 0) return { id: "ci", status: "pass", message: "CI runs callsign check", details: found.map((f) => f.file), fix: null };
  return {
    id: "ci",
    status: "warn",
    message: files.length ? "CI does not run callsign check" : "No CI configuration found",
    details: files.map((f) => f.file),
    fix: {
      action: "add-ci-check",
      command: null,
      autoFixable: false,
      instructions: "Add a step that runs the project's local CLI (e.g. `npx --no -- callsign check` or `pnpm exec callsign check`) next to the tests in CI. On GitHub Actions you can use the Callsign action instead: `uses: EvanGribar/Callsign@v<release>`. In a monorepo the step must run for this project (its directory, a `working-directory`, `--cwd` or `--filter`, or the workspace root).",
    },
  };
}

export function checkAgents(root: string, version: string): DoctorCheck {
  const candidates = upToRepoRoot(root).flatMap((dir) =>
    ["AGENTS.md", "CLAUDE.md"].filter((f) => readTextFile(join(dir, f), (p) => readFileSync(p, "utf8")) !== null).map((f) => shown(root, dir, f)),
  );
  const found = candidates.filter((f) => AGENTS_HEADING.test(readTextFile(join(root, f), (p) => readFileSync(p, "utf8")) ?? ""));
  if (found.length > 0) return { id: "agents", status: "pass", message: "Agent instructions found", details: found, fix: null };
  const target = candidates[0] ?? "AGENTS.md";
  return {
    id: "agents",
    status: "warn",
    message: candidates.length ? `${candidates.join(" and ")} ${candidates.length === 1 ? "has" : "have"} no "Error codes (Callsign)" section` : "No AGENTS.md or CLAUDE.md with Callsign instructions",
    details: [],
    fix: {
      action: "add-agent-instructions",
      command: null,
      autoFixable: false,
      instructions: `Append this block to ${target}, replacing \`npx --no -- callsign\` with the project's own runner (pnpm exec callsign, yarn callsign, bun run callsign) if it is not npm:\n\n${AGENTS_SNIPPET}`,
      docs: docsUrl(version, "agents.md"),
    },
  };
}
