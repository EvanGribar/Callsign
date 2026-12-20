import { addThrowSummaries, emptyThrowSummary, type ThrowSummary } from "./throws.js";
/**
 * Running a command over every Callsign project in a workspace, from its root.
 * Each project keeps its own namespace, registry and baseline; results are
 * reported per project, and `check` also lists every issue with a path from the
 * workspace root, so an agent can act on it without changing directory.
 */
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { BoundaryError, isInsideRoot, isSymlink } from "./boundary.js";
import { changedFilesFor, stagedFilesFor } from "./changed.js";
import { check, checkAndFix, type AppliedFix, type CheckFixOptions, type CheckIssue, type CheckOptions, type CheckResult } from "./check.js";
import { CONFIG_FILE, ConfigError, loadConfig, type LoadedConfig } from "./config.js";
import { CURRENT, DiffSourceError, diff, type DiffResult } from "./diff.js";
import { generate, PROVISIONAL_NOTICE, type GenerateOptions, type GenerateResult } from "./generate.js";
import { routeWorkspacePaths } from "./target-paths.js";
import type { FixHint } from "./hints.js";
import { ManifestFileError, locateManifest, readManifest } from "./manifests.js";
import type { WorkspaceProject } from "./workspaces.js";

export interface LoadedProject extends WorkspaceProject {
  loaded: LoadedConfig;
}

/** Load each project's config; an invalid one stops the command, naming the project. */
export function loadProjects(projects: WorkspaceProject[]): LoadedProject[] {
  return projects.map((p) => {
    try {
      return { ...p, loaded: loadConfig(p.root) };
    } catch (err) {
      if (err instanceof ConfigError) throw new ConfigError(`${join(p.dir, CONFIG_FILE).replace(/\\/g, "/")}: ${err.message}`, err.details);
      throw err;
    }
  });
}

/** `{ dir, name, namespace }`: how a project is shown in results. */
export function describeProject(p: LoadedProject): { dir: string; name: string | null; namespace: string } {
  return { dir: p.dir, name: p.name, namespace: p.loaded.config.namespace };
}

/** A path from the workspace root. */
export function fromRoot(dir: string, file: string): string {
  return dir === "." ? file : `${dir}/${file}`;
}

/** Namespaces used by more than one project: their codes could not be told apart in logs. */
export function namespaceConflicts(projects: LoadedProject[]): { namespace: string; dirs: string[] }[] {
  const by = new Map<string, string[]>();
  for (const p of projects) {
    const ns = p.loaded.config.namespace;
    by.set(ns, [...(by.get(ns) ?? []), p.dir]);
  }
  return [...by].filter(([, dirs]) => dirs.length > 1).map(([namespace, dirs]) => ({ namespace, dirs }));
}

export type WorkspaceIssue = Omit<CheckIssue, "type" | "fix"> & {
  type: CheckIssue["type"] | "namespace-conflict";
  /** The project directory the issue belongs to, from the workspace root. */
  workspace: string;
  fix: FixHint | { action: "choose-namespace"; command: null; autoFixable: false; instructions: string };
};

export interface WorkspaceCheckResult {
  ok: boolean;
  /** True when every issue can be fixed by running `callsign check --fix` at the workspace root. */
  autoFixable: boolean;
  /** Every issue, with `file` relative to the workspace root and `workspace` naming its project. */
  issues: WorkspaceIssue[];
  summary: { projects: number; filesAnalyzed: number; errorLocations: number; identified: number; ambiguous: number; throws: ThrowSummary };
  workspaces: ({ dir: string; name: string | null; namespace: string } & CheckResult)[];
  /** Present with `--fix`: remediation actions applied (or planned when `--dry-run`) across workspace projects. */
  appliedFixes?: AppliedFix[];
  /** Present with `--fix --dry-run`: true when no files were written. */
  dryRun?: boolean;
  /** Present with `--fix --dry-run` when any project would mint provisional preview codes. */
  provisional?: boolean;
  /** Present with `--fix --dry-run` when any project would mint provisional preview codes. */
  provisionalNotice?: string | null;
}

function aggregateWorkspaceCheck(
  projects: LoadedProject[],
  workspaces: WorkspaceCheckResult["workspaces"],
  extra: Partial<Pick<WorkspaceCheckResult, "appliedFixes" | "dryRun" | "provisional" | "provisionalNotice">> = {},
): WorkspaceCheckResult {
  const issues: WorkspaceIssue[] = namespaceConflicts(projects).map((c) => ({
    type: "namespace-conflict",
    workspace: c.dirs[1]!,
    file: fromRoot(c.dirs[1]!, CONFIG_FILE),
    message: `Namespace ${c.namespace} is used by ${c.dirs.join(", ")}, so their error codes cannot be told apart`,
    fix: {
      action: "choose-namespace",
      command: null,
      autoFixable: false,
      instructions: `Give each project its own namespace in its ${CONFIG_FILE}. Only change a namespace before its codes ship; otherwise ask the owner, because existing codes keep the old one.`,
    },
  }));
  for (const w of workspaces) {
    for (const i of w.issues) issues.push({ ...i, workspace: w.dir, ...(i.file !== undefined ? { file: fromRoot(w.dir, i.file) } : {}) });
  }
  const sum = (k: "filesAnalyzed" | "errorLocations" | "identified" | "ambiguous") => workspaces.reduce((n, w) => n + w.summary[k], 0);
  return {
    ok: issues.length === 0,
    autoFixable: issues.length > 0 && issues.every((i) => i.fix.autoFixable),
    issues,
    summary: {
      projects: workspaces.length,
      filesAnalyzed: sum("filesAnalyzed"),
      errorLocations: sum("errorLocations"),
      identified: sum("identified"),
      ambiguous: sum("ambiguous"),
      throws: workspaces.reduce((acc, w) => addThrowSummaries(acc, w.summary.throws), emptyThrowSummary()),
    },
    workspaces,
    ...extra,
  };
}

export async function checkWorkspace(
  projects: LoadedProject[],
  options: CheckOptions & { workspaceRoot?: string },
): Promise<WorkspaceCheckResult> {
  const workspaces: WorkspaceCheckResult["workspaces"] = [];
  // `--changed` / `--staged`: ask git once per repository, not once per package.
  const changed = options.changed === undefined ? undefined : changedFilesFor(projects.map((p) => p.loaded.root), options.changed === true ? undefined : options.changed);
  const staged = options.staged ? stagedFilesFor(projects.map((p) => p.loaded.root)) : undefined;
  const routedPaths =
    options.paths !== undefined
      ? routeWorkspacePaths(options.workspaceRoot ?? process.cwd(), projects.map((p) => ({ root: p.loaded.root })), options.paths)
      : undefined;
  for (const p of projects) {
    const changedResult = changed?.get(p.loaded.root);
    const stagedResult = staged?.get(p.loaded.root);
    const resolvedPaths = routedPaths?.get(p.loaded.root);
    const projectOpts: CheckOptions = {
      ...options,
      ...(changedResult !== undefined ? { changedResult } : {}),
      ...(stagedResult !== undefined ? { stagedResult } : {}),
      ...(resolvedPaths !== undefined ? { paths: undefined, resolvedPaths } : {}),
    };
    workspaces.push({ ...describeProject(p), ...(await check(p.loaded, projectOpts)) });
  }
  return aggregateWorkspaceCheck(projects, workspaces);
}

export async function generateWorkspace(
  workspaceRoot: string,
  projects: LoadedProject[],
  options: GenerateOptions,
): Promise<({ dir: string; name: string | null; namespace: string; ok: boolean } & GenerateResult)[]> {
  const staged = options.staged ? stagedFilesFor(projects.map((p) => p.loaded.root)) : undefined;
  if (staged) {
    for (const answer of staged.values()) {
      if (!answer.ok) {
        throw new ConfigError(`Cannot resolve --staged files: ${answer.reason}`);
      }
    }
  }
  const routedPaths =
    options.paths !== undefined
      ? routeWorkspacePaths(workspaceRoot, projects.map((p) => ({ root: p.loaded.root })), options.paths)
      : undefined;
  const results: ({ dir: string; name: string | null; namespace: string; ok: boolean } & GenerateResult)[] = [];
  for (const p of projects) {
    const stagedResult = staged?.get(p.loaded.root);
    const resolvedPaths = routedPaths?.get(p.loaded.root);
    const projectOpts: GenerateOptions = {
      ...options,
      ...(stagedResult !== undefined ? { stagedResult } : {}),
      ...(resolvedPaths !== undefined ? { paths: undefined, resolvedPaths } : {}),
    };
    const r = await generate(p.loaded, projectOpts);
    const ok = r.problems.length === 0 && r.duplicates.length === 0 && r.skipped.length === 0 && r.invalid.length === 0 && r.reused.length === 0;
    results.push({ ...describeProject(p), ok, ...r });
  }
  return results;
}

export async function checkWorkspaceAndFix(projects: LoadedProject[], options: CheckOptions & CheckFixOptions): Promise<WorkspaceCheckResult> {
  const workspaces: WorkspaceCheckResult["workspaces"] = [];
  const appliedFixes: AppliedFix[] = [];
  for (const p of projects) {
    const r = await checkAndFix(p.loaded, options);
    workspaces.push({ ...describeProject(p), ...r });
    for (const f of r.appliedFixes ?? []) appliedFixes.push({ ...f, workspace: p.dir });
  }
  const dryRun = Boolean(options.dryRun);
  const provisional = dryRun && workspaces.some((w) => w.provisional);
  return aggregateWorkspaceCheck(projects, workspaces, {
    appliedFixes,
    ...(dryRun ? { dryRun: true, ...(provisional ? { provisional: true, provisionalNotice: PROVISIONAL_NOTICE } : {}) } : {}),
  });
}

/** One project's part of `callsign diff` at a workspace root: the comparison, or why it could not be made. */
export type WorkspaceDiffEntry = { dir: string; name: string | null; namespace: string } & (
  | DiffResult
  | { skipped: { type: string; message: string; details: string[] } }
);

function isWorkspaceFile(workspaceRoot: string, path: string): boolean {
  if (!isInsideRoot(workspaceRoot, path) || isSymlink(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * What `ref` means for project `p`. A manifest file is found relative to the project first, then
 * relative to the workspace root (where the command ran), so `packages/a/callsign-manifest-1.0.0.json`
 * works from the root. The second tells that it was found outside the project.
 */
function refFor(workspaceRoot: string, p: LoadedProject, ref: string): { ref: string; fromRoot: boolean } {
  if (ref === CURRENT) return { ref, fromRoot: false };
  const jsonPath = /\.json$/i.test(ref);
  try {
    locateManifest(p.root, ref, { versionOnly: !jsonPath });
    return { ref, fromRoot: false };
  } catch (err) {
    if (!(err instanceof ManifestFileError)) {
      if (!(err instanceof BoundaryError) || !isInsideRoot(workspaceRoot, resolve(workspaceRoot, ref))) throw err;
    }
  }
  if (!jsonPath) return { ref, fromRoot: false };
  const abs = resolve(workspaceRoot, ref);
  if (!isInsideRoot(workspaceRoot, abs)) {
    throw new BoundaryError(`Manifest path resolves outside the workspace root: ${ref}`);
  }
  return isWorkspaceFile(workspaceRoot, abs) ? { ref: abs, fromRoot: true } : { ref, fromRoot: false };
}

/**
 * `callsign diff` over every project. A project that cannot be compared (it has no manifest for a release
 * the others do, or a manifest file named from the root belongs to another project's namespace) is reported
 * as skipped instead of stopping the others. When no project can be compared the first error is thrown, so a
 * mistyped release still fails the command.
 */
export function diffWorkspace(workspaceRoot: string, projects: LoadedProject[], from: string, to: string): WorkspaceDiffEntry[] {
  const first: unknown[] = [];
  const entries = projects.map((p): WorkspaceDiffEntry => {
    try {
      const sides = [refFor(workspaceRoot, p, from), refFor(workspaceRoot, p, to)];
      for (const side of sides) {
        if (!side.fromRoot) continue;
        const namespace = readManifest(side.ref, workspaceRoot).namespace;
        if (namespace !== p.loaded.config.namespace) {
          throw new DiffSourceError("diff-source-not-found", `${side.ref} is a manifest for namespace ${namespace}, not ${p.loaded.config.namespace}`);
        }
      }
      return { ...describeProject(p), ...diff(p.loaded, sides[0]!.ref, sides[1]!.ref, { manifestRoot: workspaceRoot }) };
    } catch (err) {
      if (!(err instanceof DiffSourceError || err instanceof ManifestFileError)) throw err;
      first.push(err);
      return { ...describeProject(p), skipped: { type: err.type, message: err.message, details: err.details } };
    }
  });
  if (first.length === entries.length && first.length > 0) throw first[0];
  return entries;
}

/** A command that needs one project was run at a workspace root with several. */
export class WorkspaceRootError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "WorkspaceRootError";
  }
}
