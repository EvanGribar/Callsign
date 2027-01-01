#!/usr/bin/env node
// Prints the GitHub release notes for a tag: install instructions with the release's tarball
// URLs, then that version's section of CHANGELOG.md, then its contributors.
// Usage: node scripts/release-notes.mjs v0.1.0
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { wheelFilename } from "./python-wheel.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

const BOT_AUTHORS = new Set([
  "dependabot[bot]",
  "github-actions[bot]",
  "capy-ai[bot]",
  "release-please[bot]",
  "googleapis/release-please",
]);

function compareVersions(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** Returns the highest vX.Y.Z tag below tag, or null when there is none. */
export function previousReleaseTag(tags, tag) {
  const target = /^v(\d+)\.(\d+)\.(\d+)/.exec(tag);
  if (!target) return null;
  const targetVersion = target.slice(1, 4).map(Number);
  let previous = null;
  let previousVersion = null;
  for (const candidate of tags) {
    const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec(candidate);
    if (!match) continue;
    const version = match.slice(1, 4).map(Number);
    if (compareVersions(version, targetVersion) >= 0) continue;
    if (!previousVersion || compareVersions(version, previousVersion) > 0) {
      previous = candidate;
      previousVersion = version;
    }
  }
  return previous;
}

/** Returns the GitHub login encoded in a GitHub noreply address, or null. */
export function githubLogin(email) {
  const match = /^(?:\d+\+)?([A-Za-z0-9-]+)@users\.noreply\.github\.com$/i.exec(email.trim());
  return match ? match[1] : null;
}

export function isBot({ name, email }) {
  const normalizedName = name.trim().toLowerCase();
  const local = email.trim().toLowerCase().split("@")[0].replace(/^\d+\+/, "");
  return BOT_AUTHORS.has(normalizedName) || BOT_AUTHORS.has(local) || local === "release-please";
}

/** Parses git log output produced with --format=%aN%x00%aE. */
export function parseAuthors(output) {
  const authors = [];
  for (const line of output.split(/\r?\n/)) {
    const separator = line.indexOf("\0");
    if (separator === -1) continue;
    const name = line.slice(0, separator).trim();
    const email = line.slice(separator + 1).trim();
    if (name) authors.push({ name, email });
  }
  return authors;
}

function renderAuthorName(name) {
  // A code span keeps a Git author name literal in the published Markdown.
  const singleLine = name.replace(/[\r\n]+/g, " ");
  let delimiterLength = 1;
  for (const [backticks] of singleLine.matchAll(/`+/g)) {
    delimiterLength = Math.max(delimiterLength, backticks.length + 1);
  }
  const delimiter = "`".repeat(delimiterLength);
  return `${delimiter} ${singleLine} ${delimiter}`;
}

/** Formats authors for release Markdown, deduplicated and sorted by their display names. */
export function formatContributors(authors) {
  const loginByName = new Map();
  for (const author of authors) {
    if (isBot(author)) continue;
    const login = githubLogin(author.email);
    if (login) loginByName.set(author.name.toLowerCase(), login);
  }
  const seen = new Map();
  for (const author of authors) {
    if (isBot(author)) continue;
    const login = githubLogin(author.email) ?? loginByName.get(author.name.toLowerCase()) ?? null;
    const display = login ? `@${login}` : author.name;
    if (!display) continue;
    const key = login ? `login:${login.toLowerCase()}` : `name:${display.toLowerCase()}`;
    if (!seen.has(key)) seen.set(key, { display, login });
  }
  return [...seen.values()]
    .sort(({ display: a }, { display: b }) => {
      const left = a.replace(/^@/, "").toLowerCase();
      const right = b.replace(/^@/, "").toLowerCase();
      if (left !== right) return left < right ? -1 : 1;
      return a < b ? -1 : a > b ? 1 : 0;
    })
    .map(({ display, login }) => (login ? display : renderAuthorName(display)));
}

/** Lists formatted contributors for the commits between the previous release tag and tag. */
export function releaseContributors(tag, { cwd = repoRoot, run = (args) => git(args, cwd) } = {}) {
  try {
    if (run(["rev-parse", "--is-shallow-repository"]).trim() === "true") return [];
    const tags = run(["tag", "--list", "v*.*.*"])
      .split(/\r?\n/)
      .map((name) => name.trim())
      .filter(Boolean);
    const previous = previousReleaseTag(tags, tag);
    if (!previous) return [];
    const log = run(["log", "--format=%aN%x00%aE", `${previous}..${tag}`]);
    return formatContributors(parseAuthors(log));
  } catch {
    return [];
  }
}

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}

/** Returns the CHANGELOG.md section for a version, heading included, up to the next heading. */
export function changelogSection(changelog, version) {
  // Matches hand-written ("## [0.1.0] - 2026-12-08") and release-please ("## [0.2.0](url) (date)",
  // "### [0.1.1](url) (date)") headings.
  const start = changelog.search(new RegExp(`^###? \\[${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]`, "m"));
  if (start === -1) throw new Error(`CHANGELOG.md has no section for ${version}`);
  const rest = changelog.slice(start);
  const end = rest.slice(3).search(/^###? \[|^\[[^\]]+\]: /m);
  return (end === -1 ? rest : rest.slice(0, end + 3)).trimEnd();
}

function main() {
  const tag = process.argv[2];
  if (!/^v\d+\.\d+\.\d+/.test(tag ?? "")) throw new Error("Usage: release-notes.mjs vX.Y.Z");
  const version = tag.slice(1);
  const repo = process.env.GITHUB_REPOSITORY || "EvanGribar/Callsign";
  const base = `https://github.com/${repo}/releases/download/${tag}`;
  const pyWheel = wheelFilename(version);

  const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
  const section = changelogSection(changelog, version).split("\n").slice(1).join("\n").trim();
  const contributors = releaseContributors(tag);
  const contributorsSection = contributors.length
    ? `\n## Contributors\n\n${contributors.map((contributor) => `- ${contributor}`).join("\n")}\n`
    : "";

  process.stdout.write(`## Install

Run the one-command installer from your project directory (verifies SHA-256 hashes and runs \`callsign setup\`):

\`\`\`bash
curl -fsSLO ${base}/callsign-install.mjs
node callsign-install.mjs --namespace APP
rm callsign-install.mjs
\`\`\`

Or install from npm (published via OIDC Trusted Publishing with provenance; always use the \`@callsign-dev/\` scope, never bare \`callsign\`):

\`\`\`bash
npm install @callsign-dev/runtime@${version}
npm install --save-dev @callsign-dev/cli@${version}
\`\`\`

Or install packages directly from this release:

\`\`\`bash
# JavaScript / TypeScript
npm install ${base}/callsign-runtime-${version}.tgz
npm install --save-dev ${base}/callsign-cli-${version}.tgz

# Python
pip install ${base}/${pyWheel}

# Go
go get github.com/${repo}/runtimes/go/callsign@${tag}
\`\`\`

\`pnpm add\` takes the same URLs. The lockfile pins each URL with an integrity hash. Verify downloads against \`SHA256SUMS\`, or check the signed build provenance: \`gh attestation verify <file> --repo ${repo}\`. CycloneDX SBOMs (\`*.cdx.json\`) are attached. See [Security](https://github.com/${repo}/blob/${tag}/docs/security.md).

Coding agents: install the Callsign plugin (Claude Code or Codex) or skill and ask it to set Callsign up.
See the [README](https://github.com/${repo}#readme).

${section}
${contributorsSection}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)) main();
