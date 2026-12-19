/** Shared by run.mjs and sample.mjs: pinned repositories, checkout and scanning. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../packages/cli/dist/index.js";
import { scanFailures } from "../../packages/cli/dist/failures.js";
import { TEST_FILES } from "../compat/lib/measure.mjs";

export const here = dirname(fileURLToPath(import.meta.url));
export const { repos } = JSON.parse(readFileSync(join(here, "repos.json"), "utf8"));
export const { labels } = JSON.parse(readFileSync(join(here, "labels.json"), "utf8"));
export const defaultCache = join(tmpdir(), "callsign-failures-repos");

const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

export function checkout(repo, cache) {
  const dir = join(cache, repo.name);
  if (!existsSync(join(dir, ".git"))) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", repo.url);
  }
  let head = "";
  try {
    head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
  } catch {}
  if (head !== repo.commit) {
    if (repo.sparse) {
      git(dir, "sparse-checkout", "init", "--cone");
      git(dir, "sparse-checkout", "set", ...repo.sparse);
    }
    git(dir, "fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", repo.commit);
    git(dir, "checkout", "-q", "--force", "FETCH_HEAD");
    const now = git(dir, "rev-parse", "HEAD").trim();
    if (now !== repo.commit) throw new Error(`${repo.name}: expected ${repo.commit}, got ${now}`);
  }
  return dir;
}

/** Scan a pinned repository with the default configuration, tests excluded. */
export async function scanRepo(repo, cache) {
  const root = checkout(repo, cache);
  const loaded = loadConfig(root);
  if (repo.include) loaded.config.include = repo.include;
  loaded.exclude.push(...TEST_FILES, ...(repo.exclude ?? []), "**/*.d.ts", "**/migrations/**", "**/*.stories.*");
  const t0 = performance.now();
  const report = await scanFailures(loaded);
  return { root, report, ms: Math.round(performance.now() - t0) };
}
