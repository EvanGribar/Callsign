// Helpers for action/run.mjs that need no tarball or install, so they can be tested on their own.
import { spawnSync } from "node:child_process";

/** The hidden marker that identifies this action's pull request comment for one project folder. */
export function markerFor(rel) {
  const dir = String(rel ?? "").replace(/\\/g, "/");
  // The repository root keeps the original marker, so comments written by older releases are still updated.
  if (dir === "" || dir === ".") return "<!-- callsign-action -->";
  // `-` is escaped so a folder name can never close the HTML comment early.
  return `<!-- callsign-action:${encodeURIComponent(dir).replace(/-/g, "%2D")} -->`;
}

/** The comment to update: ours first (a bot), else any comment that starts with the marker. */
export function findExisting(comments, marker) {
  const mine = comments.filter((c) => typeof c?.body === "string" && c.body.startsWith(marker));
  return mine.find((c) => c.user?.type === "Bot") ?? mine[0];
}

/**
 * Creates the pull request comment for `marker`, or updates the one written before. Looks through
 * every page of comments. Never throws: returns `{ ok: true }` or `{ ok: false, message }`.
 */
export async function upsertComment({
  api,
  number,
  token,
  marker,
  body,
  timeoutMs = 30_000,
  maxPages = 50,
  fetchImpl = fetch,
}) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/vnd.github+json",
    "content-type": "application/json",
  };
  const call = (url, init = {}) => fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs), ...init });
  try {
    const comments = [];
    for (let page = 1; page <= maxPages; page++) {
      const list = await call(`${api}/${number}/comments?per_page=100&page=${page}`);
      if (!list.ok) throw new Error(`listing comments answered ${list.status}`);
      const batch = await list.json();
      comments.push(...batch);
      if (batch.length < 100) break;
    }
    const existing = findExisting(comments, marker);
    let res = existing
      ? await call(`${api}/comments/${existing.id}`, { method: "PATCH", body: JSON.stringify({ body }) })
      : null;
    // A matching comment somebody else wrote cannot be edited: post our own instead.
    if (!res || res.status === 403 || res.status === 404)
      res = await call(`${api}/${number}/comments`, { method: "POST", body: JSON.stringify({ body }) });
    if (!res.ok) throw new Error(`saving the comment answered ${res.status}`);
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e?.name === "TimeoutError" ? "the request timed out" : e.message };
  }
}

/**
 * Makes sure `origin/<base>` and HEAD share a merge base, deepening a shallow checkout
 * (`actions/checkout` defaults to `fetch-depth: 1`) when they do not. Returns whether they do.
 */
export function ensureBase(cwd, base, env = process.env, depth = 1000) {
  const git = (args) => spawnSync("git", args, { cwd, encoding: "utf8", env });
  const baseRef = `origin/${base}`;
  const have = () =>
    git(["rev-parse", "--verify", "--quiet", baseRef]).status === 0 &&
    git(["merge-base", baseRef, "HEAD"]).status === 0;
  if (have()) return true;
  const isShallow = () => git(["rev-parse", "--is-shallow-repository"]).stdout?.trim() === "true";
  const baseSpec = `+refs/heads/${base}:refs/remotes/origin/${base}`;
  // Fetch the base branch on its own first so an unpushed local or fork HEAD cannot abort it.
  git(["fetch", "--no-tags", ...(isShallow() ? [`--depth=${depth}`] : []), "origin", baseSpec]);
  if (have()) return true;
  if (isShallow()) {
    const head = git(["rev-parse", "HEAD"]).stdout?.trim();
    if (head) {
      // Deepen HEAD separately when a shallow checkout does not yet reach the merge base.
      git(["fetch", "--no-tags", `--depth=${depth}`, "origin", head]);
      if (have()) return true;
    }
  }
  if (isShallow()) {
    git(["fetch", "--no-tags", "--unshallow", "origin", baseSpec]);
  }
  return have();
}

/** Wraps text in a Markdown code fence longer than any backtick run inside the text. */
export function formatCodeBlock(text, lang = "text") {
  let longest = 0;
  for (const match of String(text ?? "").matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}\n${fence}`;
}

/** Escapes `%`, `\r`, `\n`, `:`, and `,` for GitHub Actions workflow command property values. */
export function escapeWorkflowProperty(value) {
  return String(value ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
}

/** Escapes `%`, `\r`, and `\n` for GitHub Actions workflow command messages. */
export function escapeWorkflowMessage(value) {
  return String(value ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/** Combines non-empty raw stdout and stderr for safe fallback when JSON parsing fails. */
export function combineRawOutput(stdout, stderr) {
  return [stdout, stderr]
    .map((part) => String(part ?? "").trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * Parses `callsign check --json` stdout and validates the `schemaVersion: 1` envelope.
 * Returns the parsed object or `null` when stdout is not a valid Callsign check JSON envelope.
 */
export function parseCheckJson(stdout) {
  const text = String(stdout ?? "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.schemaVersion !== 1 || typeof parsed.ok !== "boolean") return null;
  const hasIssues = Array.isArray(parsed.issues);
  const hasError = Boolean(parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error));
  if (!hasIssues && !hasError) return null;
  return parsed;
}

const GENERATE_ISSUE_TYPES = new Set([
  "missing-identifier",
  "registry-missing",
  "registry-out-of-date",
  "registry-conflict",
]);

/** What to tell the user after a failed check, from structured JSON or raw text fallback. */
export function failureGuidance(input) {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    if (input.error && typeof input.error === "object") {
      const type = input.error.type ? ` (${input.error.type})` : "";
      const message = String(input.error.message ?? "Callsign exited with a configuration or runtime error.").trim();
      const hint = input.error.hint ? ` ${String(input.error.hint).trim()}` : "";
      return `callsign check failed with an error${type}: ${message}${hint}`;
    }

    const issues = Array.isArray(input.issues) ? input.issues : [];
    const types = new Set(issues.map((i) => i?.type).filter(Boolean));
    const hasBaselineStale = types.has("baseline-stale");
    const hasRetiredReused = types.has("retired-code-reused");
    const hasDuplicate = types.has("duplicate-identifier");
    const hasGenerate = issues.some((i) => GENERATE_ISSUE_TYPES.has(i?.type) || i?.fix?.action === "generate");
    const hasRecover = issues.some((i) => i?.fix?.action === "restore-registry-history" && i?.fix?.autoFixable);

    if (input.autoFixable) {
      if (issues.length > 0 && issues.every((i) => i?.type === "baseline-stale")) {
        return "callsign check failed (see the log above). Run `callsign baseline --prune` to remove stale baseline entries, then commit the updated baseline.";
      }
      if (
        issues.length === 0 ||
        issues.every((i) => GENERATE_ISSUE_TYPES.has(i?.type) || i?.fix?.action === "generate")
      ) {
        return "callsign check failed (see the log above). Run `callsign generate` to fix all of these, then commit the source and registry together.";
      }
      const steps = [];
      if (hasRecover) steps.push("`callsign recover --from <base>`");
      if (hasGenerate) steps.push("`callsign generate`");
      if (hasBaselineStale) steps.push("`callsign baseline --prune`");
      if (steps.length > 0) {
        return `callsign check failed (see the log above). Run ${steps.join(" and ")} (or \`callsign check --fix\`) to fix all of these, then commit the updated files.`;
      }
      return "callsign check failed (see the log above). Run `callsign check --fix` to fix all of these, then commit the updated files.";
    }

    if (hasRetiredReused || hasDuplicate) {
      const cmds = [];
      if (hasRetiredReused) cmds.push("`callsign generate --fix-reused`");
      if (hasDuplicate) cmds.push("`callsign generate --fix-duplicates`");
      const otherIssues = issues.some((i) => i?.type !== "retired-code-reused" && i?.type !== "duplicate-identifier");
      const tail = otherIssues
        ? " Review the remaining issues in the log above and apply their listed fixes."
        : " Then commit the source and registry together.";
      return `callsign check failed (see the log above). Run ${cmds.join(" and ")} to assign new identifiers where needed.${tail}`;
    }

    return "callsign check failed (see the log above). Each problem lists its own fix; these need a change by hand, so `callsign generate` will not resolve them.";
  }

  const text = String(input ?? "");
  if (/Run `[^`]*\bcallsign(?:\.js)? generate`(?: here)? to fix all of these/.test(text)) {
    return "callsign check failed (see the log above). Run `callsign generate` to fix what it can, then commit the source and registry together.";
  }
  if (/Run `[^`]*\bcallsign(?:\.js)? baseline --prune`(?: here)? to fix all of these/.test(text)) {
    return "callsign check failed (see the log above). Run `callsign baseline --prune` to remove stale baseline entries, then commit the updated baseline.";
  }
  if (/Run `[^`]*\bcallsign(?:\.js)? check --fix[^`]*`(?: here)? to fix all of these/.test(text)) {
    return "callsign check failed (see the log above). Run `callsign check --fix` to fix all of these, then commit the updated files.";
  }
  return "callsign check failed (see the log above). Each problem lists its own fix; these need a change by hand, so `callsign generate` will not resolve them.";
}

/** Resolves an issue file path relative to the repository root when `working-directory` is a subdirectory. */
export function resolveAnnotationPath(file, workingDir = "") {
  const cleanFile = String(file ?? "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "");
  const cleanDir = String(workingDir ?? "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  if (!cleanDir || cleanDir === ".") return cleanFile;
  if (!cleanFile) return cleanDir;
  return `${cleanDir}/${cleanFile}`;
}

/**
 * Formats GitHub Actions inline `::error` annotations for issues that have file locations.
 * Caps output to `maxAnnotations` (default 10) to respect GitHub Actions per-step limits.
 */
export function formatIssueAnnotations(issues, { workingDir = "", maxAnnotations = 10 } = {}) {
  const located = (Array.isArray(issues) ? issues : []).filter(
    (issue) => typeof issue?.file === "string" && issue.file.trim().length > 0,
  );
  const shown = located.slice(0, maxAnnotations);
  const annotations = shown.map((issue) => {
    const repoPath = resolveAnnotationPath(issue.file, workingDir);
    const props = [`file=${escapeWorkflowProperty(repoPath)}`];
    if (typeof issue.line === "number" && Number.isInteger(issue.line) && issue.line > 0) {
      props.push(`line=${issue.line}`);
    }
    const title = issue.type ? `Callsign (${issue.type})` : "Callsign";
    props.push(`title=${escapeWorkflowProperty(title)}`);
    const fixText = issue.fix?.instructions ? ` Fix: ${issue.fix.instructions}` : "";
    const message = `${issue.message ?? "Callsign check issue."}${fixText}`;
    return `::error ${props.join(",")}::${escapeWorkflowMessage(message)}`;
  });
  return {
    annotations,
    totalLocated: located.length,
    omitted: Math.max(0, located.length - shown.length),
  };
}

/** Renders a single structured check issue as readable lines. */
function formatIssueLines(issue) {
  const lines = [];
  const loc = issue.file
    ? typeof issue.line === "number" && issue.line > 0
      ? `${issue.file}:${issue.line}`
      : issue.file
    : issue.workspace || "";
  const tag = issue.type ? `[${issue.type}]` : "";
  const header = [loc, tag].filter(Boolean).join(" ");
  if (header) {
    lines.push(header);
    lines.push(`  ${issue.message ?? ""}`);
  } else {
    lines.push(`  ${issue.message ?? ""}`);
  }
  if (issue.fix?.instructions) {
    lines.push(`  Fix: ${issue.fix.instructions}`);
  }
  return lines;
}

/** Renders a parsed `callsign check --json` result into human-readable lines. */
export function formatCheckOutput(parsed) {
  if (!parsed || typeof parsed !== "object") return "";
  if (parsed.error && typeof parsed.error === "object") {
    const lines = [`Callsign: ${parsed.error.message ?? "Unknown error"}`];
    for (const detail of parsed.error.details ?? []) {
      lines.push(`  ${detail}`);
    }
    if (parsed.error.hint) lines.push(`  Hint: ${parsed.error.hint}`);
    if (parsed.error.docs) lines.push(`  Docs: ${parsed.error.docs}`);
    return lines.join("\n");
  }

  const isWorkspace = Array.isArray(parsed.workspaces);
  const projectCount = parsed.summary?.projects ?? (isWorkspace ? parsed.workspaces.length : 0);
  const projectNote = isWorkspace ? ` (${projectCount} projects)` : "";

  if (parsed.ok) {
    const lines = [
      `Callsign check passed${projectNote}. ${parsed.summary?.identified ?? 0} identified error locations in ${parsed.summary?.filesAnalyzed ?? 0} files.`,
    ];
    if (isWorkspace) {
      for (const w of parsed.workspaces) {
        lines.push(
          `  ${w.dir === "." ? "workspace root" : w.dir} (${w.namespace}): ${w.summary?.identified ?? 0} identified`,
        );
      }
    } else {
      if (parsed.baseline?.covered) {
        lines.push(`${parsed.baseline.covered} ambiguous locations allowed by the baseline (${parsed.baseline.file}).`);
      }
      if (parsed.integrity?.compared) {
        const commit = parsed.integrity.commit ? ` (${parsed.integrity.commit.slice(0, 12)})` : "";
        lines.push(`Registry history compared with ${parsed.integrity.base}${commit}: nothing lost or rewritten.`);
      }
    }
    return lines.join("\n");
  }

  const issues = Array.isArray(parsed.issues) ? parsed.issues : [];
  const lines = [
    `Callsign check failed${projectNote} (${issues.length} ${issues.length === 1 ? "issue" : "issues"}).\n`,
  ];
  for (const issue of issues) {
    lines.push(...formatIssueLines(issue));
  }
  return lines.join("\n");
}

/**
 * Formats the Markdown Job Summary for `callsign check`, including exit-code-2 error details,
 * explicit truncation notices when output exceeds display caps, and annotation cap notices.
 */
export function formatCheckSummary({
  ok,
  scope,
  parsed = null,
  rawOutput = "",
  exitCode = ok ? 0 : 1,
  maxIssues = 20,
  maxLines = 60,
  maxAnnotations = 10,
  annotations = true,
}) {
  const notices = [];
  let bodyText = "";

  if (parsed && typeof parsed === "object") {
    if (parsed.error && typeof parsed.error === "object") {
      const fullLines = formatCheckOutput(parsed).split("\n");
      if (fullLines.length > maxLines) {
        const omittedLines = fullLines.length - maxLines;
        bodyText = fullLines.slice(0, maxLines).join("\n");
        notices.push(
          `... ${omittedLines} more ${omittedLines === 1 ? "line" : "lines"} omitted (showing first ${maxLines} of ${fullLines.length}). See the workflow log for full output.`,
        );
      } else {
        bodyText = fullLines.join("\n");
      }
    } else if (!parsed.ok && Array.isArray(parsed.issues)) {
      const totalIssues = parsed.issues.length;
      const displayedIssues = parsed.issues.slice(0, maxIssues);
      const omittedIssues = Math.max(0, totalIssues - displayedIssues.length);
      const isWorkspace = Array.isArray(parsed.workspaces);
      const projectCount = parsed.summary?.projects ?? (isWorkspace ? parsed.workspaces.length : 0);
      const projectNote = isWorkspace ? ` (${projectCount} projects)` : "";
      const lines = [
        `Callsign check failed${projectNote} (${totalIssues} ${totalIssues === 1 ? "issue" : "issues"}).\n`,
      ];
      for (const issue of displayedIssues) {
        lines.push(...formatIssueLines(issue));
      }
      const renderedLines = lines.join("\n").split("\n");
      if (omittedIssues > 0) {
        bodyText = renderedLines.slice(0, maxLines).join("\n");
        notices.push(
          `... ${omittedIssues} more ${omittedIssues === 1 ? "issue" : "issues"} omitted (showing first ${displayedIssues.length} of ${totalIssues}). See the workflow log for full output.`,
        );
      } else if (renderedLines.length > maxLines) {
        const omittedLines = renderedLines.length - maxLines;
        bodyText = renderedLines.slice(0, maxLines).join("\n");
        notices.push(
          `... ${omittedLines} more ${omittedLines === 1 ? "line" : "lines"} omitted (showing first ${maxLines} of ${renderedLines.length}). See the workflow log for full output.`,
        );
      } else {
        bodyText = renderedLines.join("\n");
      }

      const locatedCount = parsed.issues.filter((i) => typeof i?.file === "string" && i.file.trim().length > 0).length;
      if (annotations && locatedCount > maxAnnotations) {
        const extraAnnotations = locatedCount - maxAnnotations;
        notices.push(
          `Inline annotations are capped at ${maxAnnotations} per step; ${extraAnnotations} additional located ${extraAnnotations === 1 ? "issue is" : "issues are"} listed in the workflow log.`,
        );
      }
    } else {
      const fullLines = formatCheckOutput(parsed).split("\n");
      if (fullLines.length > maxLines) {
        const omittedLines = fullLines.length - maxLines;
        bodyText = fullLines.slice(0, maxLines).join("\n");
        notices.push(
          `... ${omittedLines} more ${omittedLines === 1 ? "line" : "lines"} omitted (showing first ${maxLines} of ${fullLines.length}). See the workflow log for full output.`,
        );
      } else {
        bodyText = fullLines.join("\n");
      }
    }
  } else {
    const trimmed = String(rawOutput ?? "").trim();
    const fullLines = trimmed
      ? trimmed.split("\n")
      : [`Callsign check exited with code ${exitCode} and produced no output.`];
    if (fullLines.length > maxLines) {
      const omittedLines = fullLines.length - maxLines;
      bodyText = fullLines.slice(0, maxLines).join("\n");
      notices.push(
        `... ${omittedLines} more ${omittedLines === 1 ? "line" : "lines"} omitted (showing first ${maxLines} of ${fullLines.length}). See the workflow log for full output.`,
      );
    } else {
      bodyText = fullLines.join("\n");
    }
  }

  const parts = [
    `### Callsign check: ${ok ? "passed" : "failed"}`,
    `Checked ${scope}.`,
    formatCodeBlock(bodyText, "text"),
  ];
  if (notices.length > 0) {
    parts.push(notices.join("\n\n"));
  }
  return parts.join("\n\n");
}
