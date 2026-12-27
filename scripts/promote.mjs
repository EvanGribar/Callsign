#!/usr/bin/env node
// Opens or updates the nightly -> main promotion pull request for the version on nightly.
// Run by .github/workflows/promote.yml on every push to nightly (and by hand). Does nothing when
// main already has nightly's version, when nightly is not newer than main, or when the version is
// already tagged. Merging the PR with a merge commit is what publishes the release; this script
// never merges.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { changelogSection } from "./release-notes.mjs";

const repoRoot = resolve(import.meta.dirname, "..");

export function promoteTitle(version) {
  return `Promote ${version} to main`;
}

export function promoteBody(version, section) {
  return `Merging this pull request with **Create a merge commit** publishes \`v${version}\`: release-please creates the tag and the GitHub release, and \`.github/workflows/release.yml\` builds and attaches the assets. Do not squash or rebase it.

${section}
`;
}

export function compareVersions(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function decidePromotion({ nightlyVersion, mainVersion, tagged, openPrNumber }) {
  if (compareVersions(nightlyVersion, mainVersion) <= 0) {
    return { action: "skip", reason: `main (${mainVersion}) is not behind nightly (${nightlyVersion})` };
  }
  if (tagged) return { action: "skip", reason: `v${nightlyVersion} is already tagged` };
  return { action: openPrNumber ? "update" : "create", number: openPrNumber };
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8" });
}

function main() {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!repo) throw new Error("Set GH_REPO or GITHUB_REPOSITORY");

  const nightlyVersion = JSON.parse(readFileSync(join(repoRoot, ".release-please-manifest.json"), "utf8"))["."];
  const mainManifest = JSON.parse(
    gh(["api", `repos/${repo}/contents/.release-please-manifest.json?ref=main`, "-H", "Accept: application/vnd.github.raw+json"]),
  );
  const mainVersion = mainManifest["."];
  const refs = JSON.parse(gh(["api", `repos/${repo}/git/matching-refs/tags/v${nightlyVersion}`]));
  const tagged = refs.some((ref) => ref.ref === `refs/tags/v${nightlyVersion}`);
  const openPrs = JSON.parse(gh(["pr", "list", "--head", "nightly", "--base", "main", "--state", "open", "--json", "number"]));
  const decision = decidePromotion({ nightlyVersion, mainVersion, tagged, openPrNumber: openPrs[0]?.number });

  if (decision.action === "skip") {
    console.log(`Nothing to promote: ${decision.reason}`);
    return;
  }

  const section = changelogSection(readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8"), nightlyVersion);
  const title = promoteTitle(nightlyVersion);
  const body = promoteBody(nightlyVersion, section);
  const dir = mkdtempSync(join(tmpdir(), "promote-"));
  try {
    const bodyFile = join(dir, "body.md");
    writeFileSync(bodyFile, body);
    if (decision.action === "create") {
      const url = gh(["pr", "create", "--head", "nightly", "--base", "main", "--title", title, "--body-file", bodyFile]).trim();
      console.log(`Opened ${url}`);
    } else {
      gh(["pr", "edit", String(decision.number), "--title", title, "--body-file", bodyFile]);
      console.log(`Updated promotion PR #${decision.number}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)) main();
