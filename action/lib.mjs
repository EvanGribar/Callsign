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
  const head = git(["rev-parse", "HEAD"]).stdout.trim();
  const baseSpec = `+refs/heads/${base}:refs/remotes/origin/${base}`;
  // Fetch the base branch, and HEAD again at the same depth: the merge base can be older than
  // the one commit a shallow checkout has.
  git(["fetch", "--no-tags", `--depth=${depth}`, "origin", baseSpec, ...(head ? [head] : [])]);
  if (have()) return true;
  if (git(["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true") {
    git(["fetch", "--no-tags", "--unshallow", "origin", baseSpec]);
  }
  return have();
}

/** What to tell the user after a failed check, from what the CLI itself said it can fix. */
export function failureGuidance(stdout) {
  const text = stdout ?? "";
  if (text.includes("Run `callsign generate` to fix all of these"))
    return "callsign check failed (see the log above). Run `callsign generate` to fix what it can, then commit the source and registry together.";
  return "callsign check failed (see the log above). Each problem lists its own fix; these need a change by hand, so `callsign generate` will not resolve them.";
}
