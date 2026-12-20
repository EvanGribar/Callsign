import { execFileSync } from "node:child_process";

/**
 * Files changed in the working tree compared with a git base, for
 * `check --changed`. Never throws: when git cannot answer, it returns a
 * reason, and the caller falls back to checking the whole project.
 */
export type ChangedFiles = { ok: true; base: string; files: string[] } | { ok: false; base: string; reason: string };

/**
 * Files staged in the git index, for `check --staged` and `generate --staged`.
 * Never throws: when git cannot answer, it returns a reason.
 */
export type StagedFiles = { ok: true; files: string[] } | { ok: false; reason: string };

/** Run git in `root` and return its stdout. Throws when git fails or is missing. */
export function git(root: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
}

function split(out: string): string[] {
  return out.split("\0").filter((p) => p.length > 0);
}

interface RepoMember {
  root: string;
  prefix: string;
}

/** Group project roots by their containing git repository top-level. */
function groupByRepo(roots: string[]): { repos: Map<string, RepoMember[]>; failed: string[] } {
  const repos = new Map<string, RepoMember[]>();
  const failed: string[] = [];
  for (const root of roots) {
    try {
      const [top, prefix = ""] = git(root, ["rev-parse", "--show-toplevel", "--show-prefix"]).split(/\r?\n/);
      if (!top) throw new Error("no top level");
      repos.set(top, [...(repos.get(top) ?? []), { root, prefix }]);
    } catch {
      failed.push(root);
    }
  }
  return { repos, failed };
}

/**
 * Paths are relative to `root` and use `/`. Includes committed changes since
 * the merge base with `base` (or since HEAD when no base is given), staged
 * and unstaged edits, deletions (by old path) and untracked files.
 */
export function changedFiles(root: string, base?: string): ChangedFiles {
  return changedFilesFor([root], base).get(root)!;
}

/**
 * `changedFiles` for several project roots at once (a workspace). Git is asked about each
 * repository once, at its top level, and the changed paths are partitioned per root, so a
 * 100-package monorepo costs one `rev-parse` per package plus one set of queries, instead
 * of four or five git processes per package. Roots in different repositories (submodules)
 * are queried separately. The result for each root equals `changedFiles(root, base)`.
 */
export function changedFilesFor(roots: string[], base?: string): Map<string, ChangedFiles> {
  const ref = base ?? "HEAD";
  const out = new Map<string, ChangedFiles>();
  if (ref.startsWith("-") || ref.length === 0) {
    for (const r of roots) out.set(r, { ok: false, base: ref, reason: `"${ref}" is not a git revision` });
    return out;
  }
  const { repos, failed } = groupByRepo(roots);
  for (const root of failed) {
    out.set(root, { ok: false, base: ref, reason: "not a git repository (or git is not installed)" });
  }
  for (const [top, members] of repos) {
    const answer = repoChanges(top, ref, base !== undefined);
    for (const { root, prefix } of members) {
      if (!answer.ok) {
        out.set(root, answer);
        continue;
      }
      const files = answer.files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
      out.set(root, { ok: true, base: ref, files });
    }
  }
  return out;
}

/**
 * Paths staged in the git index, relative to `root` and using `/`.
 * Excludes unstaged working-tree edits and untracked files; includes staged additions,
 * modifications, and deletions (by old path).
 */
export function stagedFiles(root: string): StagedFiles {
  return stagedFilesFor([root]).get(root)!;
}

/**
 * `stagedFiles` for several project roots at once (a workspace). Queries the git index
 * once per repository top-level and partitions staged paths per root.
 */
export function stagedFilesFor(roots: string[]): Map<string, StagedFiles> {
  const out = new Map<string, StagedFiles>();
  const { repos, failed } = groupByRepo(roots);
  for (const root of failed) {
    out.set(root, { ok: false, reason: "not a git repository (or git is not installed)" });
  }
  for (const [top, members] of repos) {
    const answer = repoStaged(top);
    for (const { root, prefix } of members) {
      if (!answer.ok) {
        out.set(root, answer);
        continue;
      }
      const files = answer.files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length));
      out.set(root, { ok: true, files });
    }
  }
  return out;
}

/** Staged paths in the git index at `top`, relative to it, sorted and deduplicated. */
function repoStaged(top: string): StagedFiles {
  try {
    const staged = split(
      git(top, ["-c", "core.quotePath=false", "diff", "--cached", "--name-only", "-z", "--no-renames", "--"]),
    );
    const files = [...new Set(staged.map((f) => f.replace(/\\/g, "/")))].sort();
    return { ok: true, files };
  } catch {
    return { ok: false, reason: "git diff --cached failed" };
  }
}

/** Changed paths of the whole repository at `top`, relative to it, sorted and deduplicated. */
function repoChanges(top: string, ref: string, merge: boolean): ChangedFiles {
  let from: string;
  try {
    from = git(top, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    return { ok: false, base: ref, reason: `git revision ${ref} was not found` };
  }
  if (merge) {
    try {
      from = git(top, ["merge-base", from, "HEAD"]).trim();
    } catch {
      return { ok: false, base: ref, reason: `${ref} has no common ancestor with HEAD` };
    }
  }
  try {
    const diffed = split(
      git(top, ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames", from, "--"]),
    );
    const untracked = split(git(top, ["ls-files", "--others", "--exclude-standard", "-z"]));
    const files = [...new Set([...diffed, ...untracked].map((f) => f.replace(/\\/g, "/")))].sort();
    return { ok: true, base: ref, files };
  } catch {
    return { ok: false, base: ref, reason: "git diff failed" };
  }
}
