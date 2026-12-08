import { execFileSync } from "node:child_process";

/**
 * Files changed in the working tree compared with a git base, for
 * `check --changed`. Never throws: when git cannot answer, it returns a
 * reason, and the caller falls back to checking the whole project.
 */
export type ChangedFiles =
  | { ok: true; base: string; files: string[] }
  | { ok: false; base: string; reason: string };

/** Run git in `root` and return its stdout. Throws when git fails or is missing. */
export function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).toString();
}

function split(out: string): string[] {
  return out.split("\0").filter((p) => p.length > 0);
}

/**
 * Paths are relative to `root` and use `/`. Includes committed changes since
 * the merge base with `base` (or since HEAD when no base is given), staged
 * and unstaged edits, deletions (by old path) and untracked files.
 */
export function changedFiles(root: string, base?: string): ChangedFiles {
  const ref = base ?? "HEAD";
  if (ref.startsWith("-") || ref.length === 0) return { ok: false, base: ref, reason: `"${ref}" is not a git revision` };
  try {
    git(root, ["rev-parse", "--is-inside-work-tree"]);
  } catch {
    return { ok: false, base: ref, reason: "not a git repository (or git is not installed)" };
  }
  let from: string;
  try {
    from = git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    return { ok: false, base: ref, reason: `git revision ${ref} was not found` };
  }
  if (base !== undefined) {
    try {
      from = git(root, ["merge-base", from, "HEAD"]).trim();
    } catch {
      return { ok: false, base: ref, reason: `${ref} has no common ancestor with HEAD` };
    }
  }
  try {
    const diffed = split(git(root, ["-c", "core.quotePath=false", "diff", "--name-only", "-z", "--no-renames", "--relative", from, "--"]));
    const untracked = split(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
    const files = [...new Set([...diffed, ...untracked].map((f) => f.replace(/\\/g, "/")))].sort();
    return { ok: true, base: ref, files };
  } catch {
    return { ok: false, base: ref, reason: "git diff failed" };
  }
}
