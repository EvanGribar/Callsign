// Extracts and verifies published GitHub release asset URLs and Go submodule tags
// cited in documentation. Used by `scripts/check-plugins.mjs --check-published`.
const SEMVER = String.raw`\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?`;
const RELEASE_URL_RE = new RegExp(
  String.raw`https://github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/releases/download/(v${SEMVER})/([A-Za-z0-9._-]+)`,
  "g",
);
const GO_TAG_RE = new RegExp(
  String.raw`github\.com/([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/runtimes/go/callsign@(v${SEMVER})(?![0-9A-Za-z._-])`,
  "g",
);

/** Parses a SHA256SUMS manifest into a Map of filename -> sha256. */
export function parseSums(text) {
  const sums = new Map();
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length >= 2) sums.set(parts[1], parts[0]);
  }
  return sums;
}

const isRetryableStatus = (res) =>
  res.status >= 500 ||
  res.status === 429 ||
  (res.status === 403 && (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")));

function retryDelayMs(res, attempt, baseDelayMs, maxDelayMs) {
  const retryAfter = res?.headers?.get("retry-after");
  if (retryAfter !== null && retryAfter !== undefined) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, maxDelayMs);
  }
  return Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
}

/** Fetches a URL, retrying transient network errors, HTTP 5xx, and GitHub rate-limit responses. */
export async function fetchWithRetry(
  url,
  options = {},
  { maxAttempts = 4, baseDelayMs = 500, maxDelayMs = 10_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), fetchImpl = fetch } = {},
) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(url, options);
      if (!isRetryableStatus(res) || attempt === maxAttempts) return res;
      await sleep(retryDelayMs(res, attempt, baseDelayMs, maxDelayMs));
    } catch (err) {
      lastError = err;
      if (attempt === maxAttempts) throw err;
      await sleep(retryDelayMs(null, attempt, baseDelayMs, maxDelayMs));
    }
  }
  throw lastError;
}

/**
 * Extracts deduplicated GitHub release download URLs and Go submodule tags from
 * `{ file, text }` entries, ignoring non-semver placeholders such as `@vX.Y.Z`.
 */
export function extractReleaseReferences(docs) {
  const assetMap = new Map();
  const goTagMap = new Map();
  for (const { file, text } of docs) {
    for (const m of text.matchAll(RELEASE_URL_RE)) {
      const repo = m[1];
      const tag = m[2];
      const asset = m[3].replace(/\.+$/, "");
      if (!asset) continue;
      const url = `https://github.com/${repo}/releases/download/${tag}/${asset}`;
      const key = `${repo}\0${tag}\0${asset}`;
      const entry = assetMap.get(key) ?? { url, repo, tag, asset, files: [] };
      if (!entry.files.includes(file)) entry.files.push(file);
      assetMap.set(key, entry);
    }
    for (const m of text.matchAll(GO_TAG_RE)) {
      const repo = m[1];
      const tag = m[2];
      const gitTag = `runtimes/go/callsign/${tag}`;
      const key = `${repo}\0${gitTag}`;
      const entry = goTagMap.get(key) ?? { repo, tag, gitTag, spec: `github.com/${repo}/runtimes/go/callsign@${tag}`, files: [] };
      if (!entry.files.includes(file)) entry.files.push(file);
      goTagMap.set(key, entry);
    }
  }
  return {
    assets: [...assetMap.values()],
    goTags: [...goTagMap.values()],
  };
}

/**
 * Verifies every extracted release asset against the published release's SHA256SUMS
 * and every Go submodule tag against the GitHub Git Refs API.
 */
export async function verifyPublishedReleaseReferences(
  { assets, goTags },
  {
    fetchImpl = fetch,
    token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "",
    apiBase = "https://api.github.com",
    sleep,
    maxAttempts,
    baseDelayMs,
    maxDelayMs,
  } = {},
) {
  const retryOpts = { fetchImpl, ...(sleep ? { sleep } : {}), ...(maxAttempts ? { maxAttempts } : {}), ...(baseDelayMs !== undefined ? { baseDelayMs } : {}), ...(maxDelayMs !== undefined ? { maxDelayMs } : {}) };
  const problems = [];

  // Group assets by (repo, tag) so SHA256SUMS is fetched once per release.
  const byRelease = new Map();
  for (const entry of assets) {
    const key = `${entry.repo}\0${entry.tag}`;
    const list = byRelease.get(key) ?? [];
    list.push(entry);
    byRelease.set(key, list);
  }

  for (const entries of byRelease.values()) {
    const { repo, tag } = entries[0];
    const sumsUrl = `https://github.com/${repo}/releases/download/${tag}/SHA256SUMS`;
    let res;
    try {
      res = await fetchWithRetry(sumsUrl, { headers: { "User-Agent": "callsign-ci" } }, retryOpts);
    } catch (err) {
      const files = [...new Set(entries.flatMap((e) => e.files))].join(", ");
      problems.push(`${files}: failed to fetch ${sumsUrl}: ${err.message}`);
      continue;
    }
    if (!res.ok) {
      const files = [...new Set(entries.flatMap((e) => e.files))].join(", ");
      problems.push(`${files}: published release ${repo}@${tag} is missing SHA256SUMS (${sumsUrl} answered HTTP ${res.status})`);
      continue;
    }
    const sums = parseSums(await res.text());
    for (const entry of entries) {
      if (entry.asset === "SHA256SUMS") continue;
      if (!sums.has(entry.asset)) {
        problems.push(`${entry.files.join(", ")}: ${entry.url} is absent from published ${tag} SHA256SUMS`);
      }
    }
  }

  const apiHeaders = {
    Accept: "application/vnd.github+json",
    "User-Agent": "callsign-ci",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  for (const entry of goTags) {
    const refUrl = `${apiBase}/repos/${entry.repo}/git/ref/tags/${entry.gitTag}`;
    let res;
    try {
      res = await fetchWithRetry(refUrl, { headers: apiHeaders }, retryOpts);
    } catch (err) {
      problems.push(`${entry.files.join(", ")}: failed to verify Go submodule tag ${entry.gitTag}: ${err.message}`);
      continue;
    }
    if (!res.ok) {
      problems.push(`${entry.files.join(", ")}: Go submodule tag ${entry.gitTag} is not published in ${entry.repo} (HTTP ${res.status})`);
    }
  }

  return {
    problems,
    checkedAssets: assets.length,
    checkedGoTags: goTags.length,
  };
}
