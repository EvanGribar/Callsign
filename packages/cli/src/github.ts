import { git } from "./changed.js";
import type { CheckIssue, CheckResult } from "./check.js";
import { normalizeRelPosix, toPosix } from "./util.js";
import type { WorkspaceCheckResult, WorkspaceIssue } from "./workspace-run.js";

type AnyCheckIssue = CheckIssue | WorkspaceIssue;

export interface FormatGithubOptions {
  /** Project or workspace root directory, used to resolve paths relative to the git repository root. */
  root?: string;
  /** Explicit POSIX path prefix from the git repository root (overrides git detection when set). */
  repoPrefix?: string;
}

/** Escapes `%`, `\r`, `\n`, `:`, and `,` for GitHub Actions workflow command property values. */
export function escapeGithubProperty(value: string): string {
  return value
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

/** Escapes `%`, `\r`, and `\n` for GitHub Actions workflow command messages. */
export function escapeGithubMessage(value: string): string {
  return value
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

function normalizePrefix(prefix: string): string {
  const posix = toPosix(prefix);
  let start = 0;
  while (posix.startsWith("./", start)) {
    start += 2;
  }
  let end = posix.length;
  while (end > start && posix.charCodeAt(end - 1) === 47 /* "/" */) {
    end--;
  }
  const clean = posix.slice(start, end);
  return clean === "." ? "" : clean;
}

/**
 * Returns the POSIX path from the git repository root to `root`, or `""` when `root`
 * is at the repository root or outside a git repository (or git is unavailable).
 */
function gitRepoPrefix(root: string): string {
  try {
    const [top, prefix = ""] = git(root, ["rev-parse", "--show-toplevel", "--show-prefix"]).split(/\r?\n/);
    if (!top) return "";
    return normalizePrefix(prefix);
  } catch {
    return "";
  }
}

function resolveGithubPath(file: string, repoPrefix: string): string {
  const cleanFile = normalizeRelPosix(file);
  if (!cleanFile || cleanFile === ".") return "";
  return repoPrefix ? normalizeRelPosix(`${repoPrefix}/${cleanFile}`) : cleanFile;
}

/**
 * Formats a single-project or workspace `callsign check` result as GitHub Actions
 * `::error` workflow commands (one line per issue, empty string when there are no issues).
 */
export function formatGithub(result: CheckResult | WorkspaceCheckResult, options: FormatGithubOptions = {}): string {
  if (result.issues.length === 0) return "";
  const repoPrefix =
    options.repoPrefix !== undefined
      ? normalizePrefix(options.repoPrefix)
      : options.root !== undefined
        ? gitRepoPrefix(options.root)
        : "";

  const lines = (result.issues as readonly AnyCheckIssue[]).map((issue) => {
    const props: string[] = [];
    if (typeof issue.file === "string" && issue.file.trim().length > 0) {
      const filePath = resolveGithubPath(issue.file, repoPrefix);
      if (filePath) {
        props.push(`file=${escapeGithubProperty(filePath)}`);
      }
    }
    if (typeof issue.line === "number" && Number.isInteger(issue.line) && issue.line > 0) {
      props.push(`line=${issue.line}`);
    }
    const title = issue.type ? `Callsign (${issue.type})` : "Callsign";
    props.push(`title=${escapeGithubProperty(title)}`);

    const fixText = issue.fix?.instructions ? ` Fix: ${issue.fix.instructions}` : "";
    const message = `${issue.message}${fixText}`;
    return `::error ${props.join(",")}::${escapeGithubMessage(message)}`;
  });

  return lines.join("\n");
}
