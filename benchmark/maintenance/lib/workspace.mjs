// Workspaces, git and source scanning for the maintenance benchmark.
//
// Both forms of the project start from the agent benchmark's fixture (benchmark/fixture), which
// is stored in Callsign form with codes produced by the real `callsign generate`:
//   - "callsign": the fixture as is, with callsign.config.json and .callsign/errors.json.
//   - "manual":   the same code with hand-written unique codes (coded(err, "ORDER_NOT_FOUND")),
//                 derived exactly as the agent benchmark's group B2, plus a hand-kept catalog,
//                 error-codes.json, holding the same fields as Callsign's registry.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transformSource, uniqueConventionalCode, BENCH_DIR, REPO_ROOT, FIXTURE_DIR } from "../../lib/workspace.mjs";

export { uniqueConventionalCode, REPO_ROOT };
export const MAINT_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const CLI = join(REPO_ROOT, "packages/cli/dist/bin.js");
const SEED_PRELOAD = pathToFileURL(join(MAINT_DIR, "lib/seeded-ids.mjs")).href;

export const CATALOG = "error-codes.json";
export const REGISTRY = ".callsign/errors.json";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "shop-dev",
  GIT_AUTHOR_EMAIL: "dev@shop.invalid",
  GIT_COMMITTER_NAME: "shop-dev",
  GIT_COMMITTER_EMAIL: "dev@shop.invalid",
  GIT_AUTHOR_DATE: "2026-11-02T09:00:00Z",
  GIT_COMMITTER_DATE: "2026-11-02T09:00:00Z",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};

export function git(ws, args, { allowFail = false } = {}) {
  const r = spawnSync("git", args, { cwd: ws, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr };
}

export function commitAll(ws, message) {
  git(ws, ["add", "-A"]);
  git(ws, ["commit", "-q", "--allow-empty", "-m", message]);
}

function listFiles(dir, base = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = join(dir, e.name);
    return e.isDirectory() ? listFiles(full, base) : [relative(base, full).split("\\").join("/")];
  });
}

/** Creates a project in `form` ("callsign" or "manual") at `dest`, committed to a fresh git repo. */
export function createProject(form, dest) {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  for (const file of listFiles(FIXTURE_DIR)) {
    if (file.startsWith("node_modules/") || file.startsWith("test/")) continue;
    if (form === "manual" && (file === "callsign.config.json" || file.startsWith(".callsign/"))) continue;
    mkdirSync(dirname(join(dest, file)), { recursive: true });
    let text = readFileSync(join(FIXTURE_DIR, file), "utf8").replace(/\r\n/g, "\n");
    if (form === "manual" && file.startsWith("src/")) text = transformSource(text, "B2");
    writeFileSync(join(dest, file), text);
  }
  if (form === "manual") {
    cpSync(join(BENCH_DIR, "variants/B2/errors.ts"), join(dest, "src/errors.ts"));
    const registry = JSON.parse(readFileSync(join(FIXTURE_DIR, REGISTRY), "utf8"));
    const catalog = {};
    for (const e of Object.values(registry.errors)) {
      catalog[uniqueConventionalCode(e.message)] = { status: "active", file: e.file, symbol: e.symbol, message: e.message };
    }
    writeCatalog(dest, catalog);
  }
  git(dest, ["init", "-q", "-b", "main"]);
  commitAll(dest, "shop-service");
}

export function readCatalog(ws) {
  return JSON.parse(readFileSync(join(ws, CATALOG), "utf8"));
}

/** Writes the catalog sorted by code, two-space JSON: the tidy format a team would keep. */
export function writeCatalog(ws, catalog) {
  const sorted = {};
  for (const code of Object.keys(catalog).sort()) sorted[code] = catalog[code];
  writeFileSync(join(ws, CATALOG), JSON.stringify(sorted, null, 2) + "\n");
}

export function readRegistry(ws) {
  return JSON.parse(readFileSync(join(ws, REGISTRY), "utf8")).errors;
}

/** Runs the real Callsign CLI with seeded code generation. Returns the parsed --json result. */
export function callsign(ws, args, seed) {
  const r = spawnSync(process.execPath, ["--import", SEED_PRELOAD, CLI, ...args, "--json", "--cwd", ws], {
    encoding: "utf8",
    env: { ...process.env, CALLSIGN_BENCH_SEED: seed },
  });
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    throw new Error(`callsign ${args.join(" ")} printed no JSON (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return { status: r.status, json };
}

export function cliBuilt() {
  return existsSync(CLI);
}

// ---------------------------------------------------------------------------------------------
// Source helpers used by scripted events. They edit text the way a developer would and fail
// loudly if an anchor is missing or ambiguous, so a scenario can never silently do nothing.

export function read(ws, file) {
  return readFileSync(join(ws, file), "utf8");
}

export function write(ws, file, text) {
  mkdirSync(dirname(join(ws, file)), { recursive: true });
  writeFileSync(join(ws, file), text);
}

export function replaceOnce(ws, file, find, replace) {
  const text = read(ws, file);
  const count = text.split(find).length - 1;
  if (count !== 1) throw new Error(`${file}: expected 1 match for ${JSON.stringify(find)}, found ${count}`);
  write(ws, file, text.replace(find, () => replace));
}

export function replaceAllInSrc(ws, find, replace) {
  for (const file of srcFiles(ws)) {
    const text = read(ws, file);
    if (text.includes(find)) write(ws, file, text.split(find).join(replace));
  }
}

export function moveFile(ws, from, to) {
  renameSync(join(ws, from), join(ws, to));
}

/** The text of a top-level function, from `export function name(` to its closing brace line. */
export function functionText(ws, file, name) {
  const text = read(ws, file);
  const start = text.indexOf(`export function ${name}(`);
  if (start < 0) throw new Error(`${file}: function ${name} not found`);
  const end = text.indexOf("\n}\n", start);
  return text.slice(start, end + 3);
}

/** Removes the line containing `needle` plus `before` lines above and `after` lines below. Returns them. */
export function cutLines(ws, file, needle, before, after) {
  const lines = read(ws, file).split("\n");
  const hits = lines.flatMap((l, i) => (l.includes(needle) ? [i] : []));
  if (hits.length !== 1) throw new Error(`${file}: expected 1 line with ${JSON.stringify(needle)}, found ${hits.length}`);
  const removed = lines.splice(hits[0] - before, before + 1 + after);
  write(ws, file, lines.join("\n"));
  return removed.join("\n") + "\n";
}

export function srcFiles(ws) {
  return listFiles(join(ws, "src")).map((f) => `src/${f}`).filter((f) => f.endsWith(".ts"));
}

/**
 * Every error site in src/, found line by line. The fixture and the scripted edits keep one
 * `throw` per line and only top-level functions, so this simple scanner is exact for them (the
 * harness test checks it against Callsign's own scan). It is independent of either approach:
 * it reads `identify(..., "CODE")` and `coded(..., "CODE")` alike.
 *   { file, line, symbol, message, code }
 */
export function scanSites(ws) {
  const sites = [];
  for (const file of srcFiles(ws)) {
    let symbol = null;
    read(ws, file)
      .split("\n")
      .forEach((text, i) => {
        const fn = /^(?:export )?(?:async )?function (\w+)/.exec(text);
        if (fn) symbol = fn[1];
        else if (/^\S/.test(text) && !text.startsWith("}")) symbol = null;
        if (!/\bthrow\b/.test(text)) return;
        const code = /(?:identify|coded)\(.*,\s*"([A-Z][A-Z0-9_-]*)"\)/.exec(text)?.[1] ?? null;
        const message = /new \w+\("([^"]*)"\)/.exec(text)?.[1] ?? null;
        sites.push({ file, line: i + 1, symbol, message, code });
      });
  }
  return sites;
}

/** Puts a code on the error thrown at `site` (manual form): throw X -> throw coded(X, "CODE"). */
export function wrapManual(ws, site, code) {
  const lines = read(ws, site.file).split("\n");
  const text = lines[site.line - 1];
  const m = /^(\s*(?:if \(.*\) )?throw )(.*);\s*$/.exec(text);
  if (!m || text.includes("coded(")) throw new Error(`cannot wrap ${site.file}:${site.line}: ${text}`);
  lines[site.line - 1] = `${m[1]}coded(${m[2]}, "${code}");`;
  write(ws, site.file, lines.join("\n"));
}

/** Changes the code at `site` (manual form). */
export function recodeManual(ws, site, code) {
  const lines = read(ws, site.file).split("\n");
  lines[site.line - 1] = lines[site.line - 1].replace(`"${site.code}")`, `"${code}")`);
  write(ws, site.file, lines.join("\n"));
}

/** Removes the identify(...) wrapper at `site` (Callsign form), as the docs say to do for a copy. */
export function unwrapIdentify(ws, site) {
  const lines = read(ws, site.file).split("\n");
  const text = lines[site.line - 1];
  const next = text.replace(/identify\((.*), "[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}"\)/, "$1");
  if (next === text) throw new Error(`no identify() at ${site.file}:${site.line}`);
  lines[site.line - 1] = next;
  write(ws, site.file, lines.join("\n"));
}
