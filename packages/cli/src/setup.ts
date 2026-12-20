import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { AGENTS_SNIPPET } from "./agents-snippet.js";
import { resolveInside } from "./boundary.js";
import { check, type CheckResult } from "./check.js";
import { CONFIG_FILE, ConfigError, loadConfig, writeExtendedConfig, writeWorkspaceRootConfig, type LoadedConfig } from "./config.js";
import { AGENTS_HEADING, checkAgents, checkCi, doctor, readPackageJson, upToRepoRoot } from "./doctor.js";
import { generate, type GenerateResult } from "./generate.js";
import { configFor, detectLanguages } from "./languages/detect.js";
import { init, type InitResult } from "./project.js";
import { discoverFiles } from "./scan.js";
import { toPosix } from "./util.js";
import { checkWorkspace, fromRoot, loadProjects, type WorkspaceCheckResult } from "./workspace-run.js";
import { clearWorkspaceCache, findWorkspace, isRootProjectConfig, listProjects, type Workspace } from "./workspaces.js";

/**
 * `callsign setup`: everything between "the CLI is installed" and "`callsign check` passes in CI",
 * in one command: a namespace, the config, a first `generate`, the CI check, the agent
 * instructions, and a list of what is left (web framework, monitoring), found the way `doctor`
 * finds it. Every step is safe to repeat: it never overwrites a file it did not create.
 */

export interface SetupStep {
  id: "config" | "generate" | "ci" | "agents";
  status: "done" | "skipped" | "failed";
  message: string;
  /** Files created or changed by this step. */
  files: string[];
}

export interface SetupResult {
  ok: boolean;
  namespace: string;
  /** What kind of project this is: the JS package manager, or null for non-JS projects. */
  packageManager: PackageManager["name"] | null;
  /** Command used to run the local Callsign CLI in this project. */
  runner: string;
  steps: SetupStep[];
  init: InitResult;
  generate: GenerateResult | null;
  check: CheckResult | null;
  /** What is left to do, most important first: the warnings `doctor` still has. Empty when done. */
  nextSteps: string[];
}

export interface WorkspaceSetupPackage {
  dir: string;
  name: string | null;
  namespace: string;
  configCreated: boolean;
  generate: GenerateResult | null;
}

export interface WorkspaceSetupResult {
  ok: boolean;
  workspace: { root: string; source: Workspace["source"] };
  /** What kind of project this is: the JS package manager, or null for non-JS projects. */
  packageManager: PackageManager["name"] | null;
  /** Command used to run the local Callsign CLI in this project. */
  runner: string;
  steps: SetupStep[];
  workspaces: WorkspaceSetupPackage[];
  check: WorkspaceCheckResult | null;
  /** What is left to do, most important first: the warnings `doctor` still has. Empty when done. */
  nextSteps: string[];
}

export type AnySetupResult = SetupResult | WorkspaceSetupResult;

export function isWorkspaceSetupResult(r: AnySetupResult): r is WorkspaceSetupResult {
  return "workspaces" in r;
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

export function detectPackageManager(root: string): PackageManager {
  for (const dir of upToRepoRoot(root)) {
    for (const [file, pm] of LOCKFILES) if (existsSync(join(dir, file))) return pm;
  }
  return { name: "npm", runner: "npx --no -- callsign" };
}

/** Detect the package manager (for JS) and the local CLI runner (for JS, Python, Go, etc.). */
export function detectCliRunner(root: string): { packageManager: PackageManager["name"] | null; runner: string } {
  for (const dir of upToRepoRoot(root)) {
    for (const [file, pm] of LOCKFILES) if (existsSync(join(dir, file))) return { packageManager: pm.name, runner: pm.runner };
  }
  if (existsSync(join(root, "package.json"))) return { packageManager: "npm", runner: "npx --no -- callsign" };
  if (existsSync(join(root, ".callsign", "cli", "callsign.js"))) return { packageManager: null, runner: "node .callsign/cli/callsign.js" };
  if (existsSync(join(root, ".callsign", "cli", "package.json"))) return { packageManager: null, runner: "node .callsign/cli/node_modules/@callsign/cli/dist/bin.js" };
  return { packageManager: null, runner: "callsign" };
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

/** Pick a deterministic, valid namespace not in `used`, appending numeric suffixes (2, 3, ...) on collision. */
export function resolveUniqueNamespace(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  for (let n = 2; ; n++) {
    const suffix = String(n);
    const candidate = `${base.slice(0, Math.max(1, 10 - suffix.length))}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

export interface SetupOptions {
  /** Defaults to one made from package.json, pyproject.toml or go.mod, or APP. Ignored when the config exists. */
  namespace?: string;
  /** Write a GitHub Actions workflow. "auto" (the default) does it only for a GitHub repository. */
  ci?: "auto" | "none";
  /** Do not touch AGENTS.md / CLAUDE.md. */
  agents?: boolean;
  /** Treat a workspace root as one project instead of setting up each package. */
  singleProject?: boolean;
}

export async function setup(root: string, version: string, options: SetupOptions = {}): Promise<AnySetupResult> {
  root = resolve(root);
  const pkg = readPackageJson(root);
  const ws = findWorkspace(root);
  const isSingleRootExisting = existsSync(join(root, CONFIG_FILE)) && isRootProjectConfig(root) && ws !== null && ws.packages.every((p) => !p.hasConfig);
  if (ws && ws.root === root && ws.packages.length > 0 && !options.singleProject && !isSingleRootExisting) {
    return setupWorkspace(root, ws, pkg, version, options);
  }

  const steps: SetupStep[] = [];
  const cli = detectCliRunner(root);
  const namespace = options.namespace ?? suggestNamespace(suggestProjectName(root)) ?? "APP";

  // 1. Config
  const initResult = await init(root, namespace);
  steps.push({
    id: "config",
    status: initResult.configCreated ? "done" : "skipped",
    message: initResult.configCreated ? `Created ${CONFIG_FILE} (namespace ${initResult.namespace})` : `Using existing ${CONFIG_FILE} (namespace ${initResult.namespace})`,
    files: initResult.configCreated ? [CONFIG_FILE] : [],
  });

  // 2. Identifiers
  const loaded = loadConfig(root);
  const gen = await generate(loaded);
  const generated = gen.problems.length === 0 && gen.duplicates.length === 0 && gen.skipped.length === 0 && gen.invalid.length === 0 && gen.reused.length === 0;
  steps.push({
    id: "generate",
    status: generated ? (gen.assigned.length > 0 || gen.registry.changed ? "done" : "skipped") : "failed",
    message: generated
      ? `${gen.assigned.length} errors got identifiers, ${gen.preserved} existing preserved`
      : "Could not finish generating identifiers; fix what is reported and run setup again",
    files: generated ? [...gen.filesChanged, ...(gen.registry.changed ? [gen.registry.path] : [])] : [],
  });
  if (!generated) return { ok: false, namespace: initResult.namespace, packageManager: cli.packageManager, runner: cli.runner, steps, init: initResult, generate: gen, check: null, nextSteps: [] };

  // 3. CI
  steps.push(options.ci === "none" ? { id: "ci", status: "skipped", message: "CI left alone (--ci none)", files: [] } : setupCi(root, pkg, version, cli.runner));

  // 4. Agent instructions
  steps.push(options.agents === false ? { id: "agents", status: "skipped", message: "Agent instructions left alone (--no-agents)", files: [] } : setupAgents(root, version, cli.runner, initResult.namespace));

  // 5. Prove it works, then list what is left.
  const checked = await check(loadConfig(root), {});
  const report = await doctor(root, version);
  const nextSteps = [
    // The unproven-throw advice (init.advice) already has its own, more specific steps.
    ...report.checks.filter((c) => (c.status === "warn" || c.status === "fail") && c.fix && !(c.id === "ambiguous" && initResult.advice.nextSteps.length > 0)).map((c) => `${c.message}. ${c.fix!.instructions}`),
  ];
  return { ok: checked.ok && steps.every((s) => s.status !== "failed"), namespace: initResult.namespace, packageManager: cli.packageManager, runner: cli.runner, steps, init: initResult, generate: gen, check: checked, nextSteps };
}

async function setupWorkspace(
  root: string,
  ws: Workspace,
  pkg: ReturnType<typeof readPackageJson>,
  version: string,
  options: SetupOptions,
): Promise<WorkspaceSetupResult> {
  const steps: SetupStep[] = [];
  const cli = detectCliRunner(root);
  const configFiles: string[] = [];
  const createdByDir = new Set<string>();

  // Collect namespaces already assigned so we never collide with or alter existing configs.
  const usedNamespaces = new Set<string>();
  if (isRootProjectConfig(root)) {
    try {
      usedNamespaces.add(loadConfig(root).config.namespace);
    } catch {}
  }
  for (const p of ws.packages) {
    if (!p.hasConfig) continue;
    try {
      usedNamespaces.add(loadConfig(join(root, p.dir)).config.namespace);
    } catch {}
  }

  // 1. Root shared config + thin per-package configs
  let rootCreated = false;
  if (!existsSync(join(root, CONFIG_FILE))) {
    writeWorkspaceRootConfig(root);
    rootCreated = true;
    configFiles.push(CONFIG_FILE);
  }
  const rootLoaded = loadConfig(root);

  for (const p of ws.packages) {
    if (p.hasConfig) continue;
    const pkgRoot = join(root, p.dir);
    const langs = detectLanguages(pkgRoot);
    const layout = configFor(langs);
    const probe: LoadedConfig = {
      root: pkgRoot,
      config: { ...rootLoaded.config, include: layout.include },
      fromFile: false,
      exclude: [...new Set([...rootLoaded.exclude, ...layout.exclude])],
    };
    const files = await discoverFiles(probe);
    if (files.length === 0) continue;
    const base = suggestNamespace(p.name) ?? suggestNamespace(basename(p.dir)) ?? "APP";
    const ns = resolveUniqueNamespace(base, usedNamespaces);
    writeExtendedConfig(pkgRoot, ns, layout.include);
    createdByDir.add(p.dir);
    configFiles.push(fromRoot(p.dir, CONFIG_FILE));
  }

  clearWorkspaceCache();
  const projects = listProjects(root) ?? [];
  const loadedProjects = loadProjects(projects);

  steps.push({
    id: "config",
    status: configFiles.length > 0 ? "done" : "skipped",
    message:
      configFiles.length > 0
        ? `Configured ${loadedProjects.length} workspace ${loadedProjects.length === 1 ? "package" : "packages"}${rootCreated ? ` with shared ${CONFIG_FILE}` : ""}`
        : `Using existing workspace configuration (${loadedProjects.length} ${loadedProjects.length === 1 ? "package" : "packages"})`,
    files: configFiles,
  });

  // 2. Identifiers across all configured projects
  const workspacePackages: WorkspaceSetupPackage[] = [];
  const genFiles: string[] = [];
  let totalAssigned = 0;
  let totalPreserved = 0;
  let anyChanged = false;
  let anyFailed = false;

  for (const p of loadedProjects) {
    const gen = await generate(p.loaded);
    const ok = gen.problems.length === 0 && gen.duplicates.length === 0 && gen.skipped.length === 0 && gen.invalid.length === 0 && gen.reused.length === 0;
    workspacePackages.push({
      dir: p.dir,
      name: p.name,
      namespace: p.loaded.config.namespace,
      configCreated: createdByDir.has(p.dir),
      generate: gen,
    });
    if (!ok) {
      anyFailed = true;
    } else {
      totalAssigned += gen.assigned.length;
      totalPreserved += gen.preserved;
      if (gen.assigned.length > 0 || gen.registry.changed) anyChanged = true;
      for (const f of gen.filesChanged) genFiles.push(fromRoot(p.dir, f));
      if (gen.registry.changed) genFiles.push(fromRoot(p.dir, gen.registry.path));
    }
  }

  steps.push({
    id: "generate",
    status: anyFailed ? "failed" : anyChanged ? "done" : "skipped",
    message: anyFailed
      ? "Could not finish generating identifiers; fix what is reported and run setup again"
      : `${totalAssigned} errors got identifiers, ${totalPreserved} existing preserved across ${loadedProjects.length} ${loadedProjects.length === 1 ? "package" : "packages"}`,
    files: anyFailed ? [] : genFiles,
  });

  if (anyFailed) {
    return {
      ok: false,
      workspace: { root: ws.root, source: ws.source },
      packageManager: cli.packageManager,
      runner: cli.runner,
      steps,
      workspaces: workspacePackages,
      check: null,
      nextSteps: [],
    };
  }

  // 3. Root-level CI
  steps.push(options.ci === "none" ? { id: "ci", status: "skipped", message: "CI left alone (--ci none)", files: [] } : setupCi(root, pkg, version, cli.runner));

  // 4. Root-level agent instructions
  const sampleNs = loadedProjects[0]?.loaded.config.namespace ?? "APP";
  steps.push(options.agents === false ? { id: "agents", status: "skipped", message: "Agent instructions left alone (--no-agents)", files: [] } : setupAgents(root, version, cli.runner, sampleNs));

  // 5. Verify with checkWorkspace and collect doctor next steps
  const checked = await checkWorkspace(loadedProjects, {});
  const nextStepsSet = new Set<string>();
  for (const p of loadedProjects) {
    const report = await doctor(p.root, version);
    for (const c of report.checks) {
      if ((c.status === "warn" || c.status === "fail") && c.fix) {
        const prefix = p.dir === "." ? "" : `${p.dir}: `;
        nextStepsSet.add(`${prefix}${c.message}. ${c.fix.instructions}`);
      }
    }
  }

  return {
    ok: checked.ok && steps.every((s) => s.status !== "failed"),
    workspace: { root: ws.root, source: ws.source },
    packageManager: cli.packageManager,
    runner: cli.runner,
    steps,
    workspaces: workspacePackages,
    check: checked,
    nextSteps: [...nextStepsSet],
  };
}

// ---------------------------------------------------------------- CI

function gitRootOf(root: string): string {
  const dirs = upToRepoRoot(root);
  const last = dirs[dirs.length - 1]!;
  return existsSync(join(last, ".git")) ? last : root;
}

function isGitHub(gitRoot: string): boolean {
  if (existsSync(join(gitRoot, ".github"))) return true;
  try {
    return /github\.com/.test(readFileSync(join(gitRoot, ".git", "config"), "utf8"));
  } catch {
    return false;
  }
}

const SAFE_WORKFLOW_VERSION = /^[0-9A-Za-z][0-9A-Za-z._+-]*$/;
const UNSAFE_WORKING_DIRECTORY = /[\r\n\x00-\x1f\x7f\u0085\u2028\u2029]/;

export function workflowFor(version: string, workingDirectory: string): string {
  if (!SAFE_WORKFLOW_VERSION.test(version)) {
    throw new ConfigError(`Refusing to write GitHub Actions workflow: invalid Callsign version ${JSON.stringify(version)}`);
  }
  if (UNSAFE_WORKING_DIRECTORY.test(workingDirectory)) {
    throw new ConfigError(`Refusing to write GitHub Actions workflow: working-directory contains control characters (${JSON.stringify(workingDirectory)})`);
  }
  const workingDirBlock = workingDirectory === "." ? "" : `\n        with:\n          working-directory: ${JSON.stringify(workingDirectory)}`;
  return `name: Callsign
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  callsign:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0 # lets the action compare with the base branch
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - uses: EvanGribar/Callsign@v${version}${workingDirBlock}
`;
}

function setupCi(root: string, pkg: ReturnType<typeof readPackageJson>, version: string, runner: string): SetupStep {
  const existing = checkCi(root, pkg);
  if (existing.status === "pass") return { id: "ci", status: "skipped", message: `CI already runs callsign check (${existing.details.join(", ")})`, files: [] };
  const gitRoot = gitRootOf(root);
  if (!isGitHub(gitRoot)) {
    return { id: "ci", status: "skipped", message: `Not a GitHub repository: add \`${runner} check\` to your CI next to the tests`, files: [] };
  }
  // The workflow belongs to the repository, which may be a parent of the project.
  const file = resolveInside(gitRoot, ".github/workflows/callsign.yml", "CI workflow");
  if (existsSync(file)) return { id: "ci", status: "skipped", message: "A .github/workflows/callsign.yml exists but does not run callsign check: fix it by hand", files: [] };
  let workflow: string;
  try {
    workflow = workflowFor(version, toPosix(relative(gitRoot, root)) || ".");
  } catch (err) {
    if (err instanceof ConfigError) return { id: "ci", status: "failed", message: err.message, files: [] };
    throw err;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, workflow);
  return { id: "ci", status: "done", message: "Added a GitHub Actions workflow that runs callsign check on every pull request", files: [toPosix(relative(root, file))] };
}

// ---------------------------------------------------------------- agent instructions

function setupAgents(root: string, version: string, runner: string, namespace: string): SetupStep {
  const existing = checkAgents(root, version);
  if (existing.status === "pass") return { id: "agents", status: "skipped", message: `Agent instructions already there (${existing.details.join(", ")})`, files: [] };
  const target = ["AGENTS.md", "CLAUDE.md"].find((f) => existsSync(join(root, f))) ?? "AGENTS.md";
  const file = resolveInside(root, target, "agent instructions");
  const block = AGENTS_SNIPPET.replaceAll("npx --no -- callsign", runner).replaceAll("APP-8F29C2A1", `${namespace}-8F29C2A1`);
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (AGENTS_HEADING.test(current)) return { id: "agents", status: "skipped", message: `${target} already has the Error codes section`, files: [] };
  writeFileSync(file, current === "" ? `${block}\n` : `${current.replace(/\s*$/, "")}\n\n${block}\n`);
  return { id: "agents", status: "done", message: `Added the Error codes section to ${target}`, files: [target] };
}
