#!/usr/bin/env node
// Keeps the setup skill's pinned release (URLs and SHA-256 hashes) true.
//
// The `callsign-setup` skill tells agents to install one specific release by URL and to check the
// downloads against hashes written in the skill, so an installation never depends on GitHub's API
// or on finding "the latest" release. This script owns that block, between
// `callsign:pinned-release` markers in skills/callsign-setup/SKILL.md.
//
//   (no flags)        check the block: right version, right URLs, well-formed hashes
//   --write           rewrite the block for the package version. Hashes come from, in order:
//                     --built <dir> (the tarballs just built, for a release PR), --published (the
//                     published release), or, if the version is unchanged, the block as it is.
//                     A leftover ./release folder is never used implicitly: between releases the
//                     hashes must be the published ones, not those of whatever main builds today.
//   --built <dir>     also require the hashes to equal <dir>/SHA256SUMS (the tarballs just built)
//   --published       also require the hashes to equal the published release's SHA256SUMS
//
// The release workflow runs --built before it publishes and --published after, and the release-please
// sync job runs --write on the release PR, so the skill can never ship hashes of the wrong files.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const SKILL = join(root, "skills/callsign-setup/SKILL.md");
const START = "<!-- callsign:pinned-release:start -->";
const END = "<!-- callsign:pinned-release:end -->";
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const value = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);

const version = JSON.parse(readFileSync(join(root, "packages/cli/package.json"), "utf8")).version;
const repo = process.env.GITHUB_REPOSITORY || "EvanGribar/Callsign";
const base = `https://github.com/${repo}/releases/download/v${version}`;
const files = {
  runtime: `callsign-runtime-${version}.tgz`,
  cli: `callsign-cli-${version}.tgz`,
  "cli-bundle": `callsign-cli-bundle-${version}.mjs`,
  installer: "callsign-install.mjs",
  python: `callsign_runtime-${version}-py3-none-any.whl`,
};
// The CLI bundle, installer and Python wheel exist from the releases that first built them; older releases have none.
const OPTIONAL = new Set(["cli-bundle", "installer", "python"]);

const parseSums = (text) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter(Boolean)
      .map((l) => l.trim().split(/\s+/).reverse()),
  );
const fetchSums = async () => {
  const res = await fetch(`${base}/SHA256SUMS`);
  if (!res.ok) throw new Error(`${base}/SHA256SUMS answered ${res.status}`);
  return parseSums(await res.text());
};

const raw = readFileSync(SKILL, "utf8");
// A core.autocrlf checkout has CRLF here: work on LF and write back the file's own line endings.
const EOL = raw.includes("\r\n") ? "\r\n" : "\n";
const text = raw.replace(/\r\n/g, "\n");
const a = text.indexOf(START);
const b = text.indexOf(END);
if (a < 0 || b < a) fail(`skills/callsign-setup/SKILL.md has no ${START} ... ${END} block`);
const block = text.slice(a + START.length, b);
const current = Object.fromEntries(
  [...block.matchAll(/^\| (runtime|cli|cli-bundle|installer|python) \| (\S+) \| `([0-9a-f]{64})` \|$/gm)].map((m) => [
    m[1],
    { url: m[2], sha: m[3] },
  ]),
);
const pinnedVersion = /Pinned release: \*\*v([^*]+)\*\*/.exec(block)?.[1];

let sums = null;
const builtDir = value("--built");
if (builtDir) sums = parseSums(readFileSync(join(builtDir, "SHA256SUMS"), "utf8"));
else if (flag("--published")) sums = await fetchSums();
else if (flag("--write") && pinnedVersion !== version) sums = await fetchSums();

if (flag("--write")) {
  const keep = (k) => (pinnedVersion === version ? current[k]?.sha : undefined);
  const row = (k) => {
    const sha = sums ? sums[files[k]] : keep(k);
    if (!sha && OPTIONAL.has(k)) return "";
    if (!sha) fail(`no SHA-256 for ${files[k]}: build the release first (pnpm pack:release) or publish it`);
    return `| ${k} | ${base}/${files[k]} | \`${sha}\` |\n`;
  };
  const next = `\nPinned release: **v${version}**\n\n| File | URL | SHA-256 |\n| --- | --- | --- |\n${row("runtime")}${row("cli")}${row("cli-bundle")}${row("installer")}${row("python")}`;
  if (next !== block)
    writeFileSync(SKILL, (text.slice(0, a + START.length) + next + text.slice(b)).replace(/\n/g, EOL));
  console.log(`pinned-release: skill pins v${version}`);
  process.exit(0);
}

const problems = [];
if (pinnedVersion !== version) problems.push(`the skill pins v${pinnedVersion}, but the packages are ${version}`);
for (const k of Object.keys(files)) {
  const e = current[k];
  if (!e && OPTIONAL.has(k) && !sums?.[files[k]]) continue;
  if (!e) problems.push(`the pinned block has no ${k} row with a 64-character SHA-256`);
  else if (e.url !== `${base}/${files[k]}`) problems.push(`${k} URL is ${e.url}, expected ${base}/${files[k]}`);
  else if (sums && sums[files[k]] !== e.sha)
    problems.push(`${k} SHA-256 ${e.sha} does not match ${sums[files[k]] ?? "(missing)"} for ${files[k]}`);
}
if (problems.length) fail(problems.join("\n  "));
console.log(
  `pinned-release: v${version} pinned${builtDir ? ", matches the tarballs just built" : flag("--published") ? ", matches the published release" : ""}.`,
);

function fail(msg) {
  console.error(`pinned-release: ${msg}`);
  process.exit(1);
}
