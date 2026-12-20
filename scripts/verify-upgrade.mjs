#!/usr/bin/env node
// Proves, with the PUBLISHED previous release and the freshly packed tarballs (not the development
// build), that upgrading a project never changes a code it already has, and that the previous
// release fails safe on a project that uses failure annotations.
//
//   node scripts/verify-upgrade.mjs --new release [--old-version 0.5.0] [--old-dir <dir>]
//
// --new         folder from `pnpm pack:release` (the CLI tarball of this checkout)
// --old-version the published release to upgrade from (default 0.5.0), downloaded from GitHub
//               Releases and checked against that release's SHA256SUMS
// --old-dir     use callsign-cli-<old-version>.tgz from this folder instead of downloading
//
// Steps, on one project folder, run alternately with the old and the new installed CLI:
//   1. the old CLI codes the project's throws                         (codes recorded)
//   2. the new CLI checks and generates: nothing changes at all       (upgrade keeps every code)
//   3. failure marks with the bracket syntax are added; the OLD CLI generates: it must not touch
//      them and must not change the registry                          (old CLI ignores marks)
//   4. the new CLI assigns their codes: every earlier code is unchanged
//   5. the OLD CLI on the annotated project: refuses the registry, exit code non-zero, no file changes
//   6. the new CLI still passes check and exposure
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const repoRoot = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    new: { type: "string" },
    "old-version": { type: "string", default: "0.5.0" },
    "old-dir": { type: "string" },
    keep: { type: "boolean", default: false },
  },
});
if (!args.new) fail("Pass --new <folder from `pnpm pack:release`>.");
const newVersion = JSON.parse(readFileSync(join(repoRoot, "packages/cli/package.json"), "utf8")).version;
const oldVersion = args["old-version"];

const work = mkdtempSync(join(tmpdir(), "callsign-upgrade-"));
let failures = 0;
const check = (name, ok, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
  if (!ok) failures++;
};
function fail(msg) {
  console.error(msg);
  process.exit(1);
}
const run = (cmd, argv, cwd) => spawnSync(cmd, argv, { cwd, encoding: "utf8", shell: process.platform === "win32" });

// -- the two installed CLIs ----------------------------------------------------------------------
async function oldTarball() {
  const name = `callsign-cli-${oldVersion}.tgz`;
  if (args["old-dir"]) return join(resolve(args["old-dir"]), name);
  const base = `https://github.com/EvanGribar/Callsign/releases/download/v${oldVersion}`;
  const get = async (f) => {
    const res = await fetch(`${base}/${f}`);
    if (!res.ok) fail(`${base}/${f} answered ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };
  const sums = Object.fromEntries(
    (await get("SHA256SUMS"))
      .toString()
      .split("\n")
      .filter(Boolean)
      .map((l) => l.trim().split(/\s+/).reverse()),
  );
  const bytes = await get(name);
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sums[name] !== sha) fail(`${name} has SHA-256 ${sha}, but the release lists ${sums[name]}`);
  const file = join(work, name);
  writeFileSync(file, bytes);
  return file;
}
function install(dir, tarball) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"cli-host","private":true}');
  const r = run("npm", ["install", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", tarball], dir);
  if (r.status !== 0) fail(`installing ${tarball} failed:\n${r.stderr}`);
  return join(dir, "node_modules/@callsign/cli/dist/bin.js");
}
const oldBin = install(join(work, "old"), await oldTarball());
const newBin = install(join(work, "new"), join(resolve(args.new), `callsign-cli-${newVersion}.tgz`));
const cli = (bin, ...argv) => run(process.execPath, [bin, ...argv], project);
const oldCli = (...a) => cli(oldBin, ...a);
const newCli = (...a) => cli(newBin, ...a);

// -- the project ---------------------------------------------------------------------------------
const project = join(work, "project");
mkdirSync(join(project, "src"), { recursive: true });
writeFileSync(join(project, "package.json"), '{"name":"app","version":"1.0.0"}\n');
writeFileSync(join(project, "callsign.config.json"), '{"namespace":"APP","include":["src/**/*.ts"]}\n');
writeFileSync(
  join(project, "src/orders.ts"),
  `export class OrderError extends Error {}\nexport function place(id: string) {\n  if (!id) throw new Error("Missing order id");\n  throw new OrderError("Order rejected");\n}\n`,
);
writeFileSync(
  join(project, "src/pay.ts"),
  `export function charge(amount: number) {\n  if (amount <= 0) throw new RangeError("Amount must be positive");\n  return amount;\n}\n`,
);
run("git", ["init", "-q"], project);

/** Every file of the project except .git, as { path: sha256 }. */
function snapshot() {
  const out = {};
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out[p.slice(project.length + 1)] = createHash("sha256").update(readFileSync(p)).digest("hex");
    }
  };
  walk(project);
  return out;
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const registry = () => JSON.parse(readFileSync(join(project, ".callsign/errors.json"), "utf8"));
const activeCodes = (r) =>
  Object.fromEntries(
    Object.entries(r.errors).map(([c, e]) => [c, `${e.status}|${e.file}|${e.symbol ?? ""}|${e.message ?? ""}`]),
  );

try {
  console.log(`Upgrade ${oldVersion} (published) -> ${newVersion} (packed from this checkout)\n`);
  check(
    "the installed CLIs are the two versions under test",
    oldCli("--version").stdout.trim() === oldVersion && newCli("--version").stdout.trim() === newVersion,
    `${oldCli("--version").stdout} / ${newCli("--version").stdout}`,
  );

  // 1
  const g1 = oldCli("generate");
  check(
    `1 ${oldVersion} codes the project's throws`,
    g1.status === 0 && Object.keys(registry().errors).length === 3,
    g1.stderr + g1.stdout,
  );
  const afterOld = snapshot();
  const codes1 = activeCodes(registry());
  check(`1 ${oldVersion} registry is the original format (schemaVersion 1)`, registry().schemaVersion === 1);

  // 2
  const c2 = newCli("check");
  const g2 = newCli("generate");
  check(
    "2 the new CLI accepts the existing project",
    c2.status === 0 && g2.status === 0,
    c2.stdout + c2.stderr + g2.stdout + g2.stderr,
  );
  check("2 upgrading changes no file: every code, comment and registry byte is the same", same(afterOld, snapshot()));

  // 3
  const orders = join(project, "src/orders.ts");
  writeFileSync(
    join(project, "src/save.ts"),
    `export function save() {\n  try {\n    run();\n  } catch {\n    // callsign:failure[user-facing] Save failed\n    return "Could not save";\n  }\n}\nexport function sync() {\n  try {\n    run();\n  } catch {\n    // callsign:failure[internal] Sync failed\n    return null;\n  }\n}\n`,
  );
  const withMarks = snapshot();
  const g3 = oldCli("generate");
  check(
    `3 ${oldVersion} on unassigned marks: exits 0 and changes no file (it does not know marks)`,
    g3.status === 0 && same(withMarks, snapshot()),
    g3.stdout + g3.stderr,
  );

  // 4
  const g4 = newCli("generate");
  const codes4 = activeCodes(registry());
  check(
    "4 the new CLI assigns the marks' codes",
    g4.status === 0 && Object.keys(codes4).length === 5,
    g4.stdout + g4.stderr,
  );
  check(
    "4 every code from before is unchanged",
    Object.entries(codes1).every(([c, v]) => codes4[c] === v),
  );
  const saved = readFileSync(join(project, "src/save.ts"), "utf8");
  check(
    "4 the brackets survive and the codes are written after them",
    /callsign:failure\[user-facing\] APP-[0-9A-F]{8} Save failed/.test(saved) &&
      /callsign:failure\[internal\] APP-[0-9A-F]{8} Sync failed/.test(saved),
  );
  check("4 registry is schemaVersion 2 only because it now holds failure sites", registry().schemaVersion === 2);
  check(
    "4 running generate again changes nothing",
    (() => {
      const before = snapshot();
      newCli("generate");
      return same(before, snapshot());
    })(),
  );

  // 5
  const annotated = snapshot();
  const c5 = oldCli("check");
  const g5 = oldCli("generate");
  check(
    `5 ${oldVersion} refuses a project with failure annotations (check fails)`,
    c5.status !== 0 && /schemaVersion is 2/.test(c5.stdout + c5.stderr),
    c5.stdout + c5.stderr,
  );
  check(
    `5 ${oldVersion} generate exits non-zero and says to upgrade`,
    g5.status !== 0 && /upgrade Callsign/.test(g5.stdout + g5.stderr),
    g5.stdout + g5.stderr,
  );
  check(`5 ${oldVersion} changed no file`, same(annotated, snapshot()));

  // 6
  const c6 = newCli("check");
  const e6 = newCli("exposure", "--json");
  check(
    "6 the new CLI still passes check and runs exposure",
    c6.status === 0 && e6.status === 0 && JSON.parse(e6.stdout).summary.failureAnnotations === 2,
    c6.stdout + c6.stderr + e6.stdout,
  );
  void orders;
} finally {
  if (!args.keep) rmSync(work, { recursive: true, force: true });
  else console.log(`\nKept ${work}`);
}
console.log(failures === 0 ? "\nAll upgrade checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
