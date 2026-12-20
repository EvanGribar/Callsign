#!/usr/bin/env node
// Proves, with PUBLISHED previous releases and the freshly packed tarballs (not the development
// build), that upgrading a project never changes a code it already has, and that releases prior
// to 0.6.0 fail safe on a project that uses failure annotations.
//
//   node scripts/verify-upgrade.mjs --new release [--old-version 0.5.0 --old-version 0.6.0] [--old-dir <dir>]
//
// --new         folder from `pnpm pack:release` (the CLI tarball of this checkout)
// --old-version published release(s) to upgrade from (repeatable or comma-separated; default:
//               0.5.0 and 0.6.0), downloaded from GitHub Releases and checked against SHA256SUMS
// --old-dir     use callsign-cli-<old-version>.tgz from this folder instead of downloading
//
// Steps, on one project folder per oldVersion, run alternately with the old and the new CLI:
//   For oldVersion < 0.6.0 (schemaVersion 1 -> 2 migration):
//     1. the old CLI codes the project's throws                         (codes recorded, schemaVersion 1)
//     2. the new CLI checks and generates: nothing changes at all       (upgrade keeps every code)
//     3. failure marks with bracket syntax are added; the OLD CLI generates: it must not touch
//        them and must not change the registry                          (old CLI ignores marks)
//     4. the new CLI assigns their codes: every earlier code is unchanged, schemaVersion becomes 2
//     5. the OLD CLI on the annotated project: refuses schemaVersion 2, exit non-zero, no file changes
//     6. the new CLI still passes check and exposure
//   For oldVersion >= 0.6.0 (schemaVersion 2 preservation):
//     1. the old CLI codes a project with throws AND failure marks      (codes recorded, schemaVersion 2)
//     2. the new CLI checks and generates: every code, mark, and registry byte is unchanged
//     3. a new unassigned failure mark is added; the new CLI assigns its code without changing earlier codes
//     4. the new CLI passes check and exposure with all failure marks accounted for
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

export const DEFAULT_OLD_VERSIONS = ["0.5.0", "0.6.0"];

export function compareSemver(a, b) {
  const pa = String(a).replace(/^v/, "").split("-")[0].split(".").map(Number);
  const pb = String(b).replace(/^v/, "").split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function capabilitiesForVersion(version) {
  const supportsFailureMarks = compareSemver(version, "0.6.0") >= 0;
  return {
    supportsFailureMarks,
    supportsSchemaV2: supportsFailureMarks,
  };
}

export function parseOldVersions(raw) {
  const list = (raw ?? [])
    .flatMap((v) => String(v).split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  return list.length > 0 ? [...new Set(list)] : [...DEFAULT_OLD_VERSIONS];
}

async function main() {
  const repoRoot = resolve(import.meta.dirname, "..");
  const { values: args } = parseArgs({
    options: {
      new: { type: "string" },
      "old-version": { type: "string", multiple: true },
      "old-dir": { type: "string" },
      keep: { type: "boolean", default: false },
    },
  });
  if (!args.new) fail("Pass --new <folder from `pnpm pack:release`>.");
  const newVersion = JSON.parse(readFileSync(join(repoRoot, "packages/cli/package.json"), "utf8")).version;
  const oldVersions = parseOldVersions(args["old-version"]);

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

  async function oldTarball(oldVersion) {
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

  /** Every file of the project except .git, as { path: sha256 }. */
  function snapshot(project) {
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
  const registry = (project) => JSON.parse(readFileSync(join(project, ".callsign/errors.json"), "utf8"));
  const activeCodes = (r) =>
    Object.fromEntries(
      Object.entries(r.errors).map(([c, e]) => [c, `${e.status}|${e.file}|${e.symbol ?? ""}|${e.message ?? ""}`]),
    );

  const SAVE_TS = `export function save() {\n  try {\n    run();\n  } catch {\n    // callsign:failure[user-facing] Save failed\n    return "Could not save";\n  }\n}\nexport function sync() {\n  try {\n    run();\n  } catch {\n    // callsign:failure[internal] Sync failed\n    return null;\n  }\n}\n`;

  try {
    const newBin = install(join(work, "new"), join(resolve(args.new), `callsign-cli-${newVersion}.tgz`));

    for (const oldVersion of oldVersions) {
      const oldBin = install(join(work, `old-${oldVersion}`), await oldTarball(oldVersion));
      const project = join(work, `project-${oldVersion}`);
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

      const cli = (bin, ...argv) => run(process.execPath, [bin, ...argv], project);
      const oldCli = (...a) => cli(oldBin, ...a);
      const newCli = (...a) => cli(newBin, ...a);
      const caps = capabilitiesForVersion(oldVersion);

      console.log(`\nUpgrade ${oldVersion} (published) -> ${newVersion} (packed from this checkout)\n`);
      check(
        `[${oldVersion}] the installed CLIs are the two versions under test`,
        oldCli("--version").stdout.trim() === oldVersion && newCli("--version").stdout.trim() === newVersion,
        `${oldCli("--version").stdout} / ${newCli("--version").stdout}`,
      );

      if (!caps.supportsFailureMarks) {
        // 1
        const g1 = oldCli("generate");
        check(
          `[${oldVersion}] 1 ${oldVersion} codes the project's throws`,
          g1.status === 0 && Object.keys(registry(project).errors).length === 3,
          g1.stderr + g1.stdout,
        );
        const afterOld = snapshot(project);
        const codes1 = activeCodes(registry(project));
        check(
          `[${oldVersion}] 1 ${oldVersion} registry is the original format (schemaVersion 1)`,
          registry(project).schemaVersion === 1,
        );

        // 2
        const c2 = newCli("check");
        const g2 = newCli("generate");
        check(
          `[${oldVersion}] 2 the new CLI accepts the existing project`,
          c2.status === 0 && g2.status === 0,
          c2.stdout + c2.stderr + g2.stdout + g2.stderr,
        );
        check(
          `[${oldVersion}] 2 upgrading changes no file: every code, comment and registry byte is the same`,
          same(afterOld, snapshot(project)),
        );

        // 3
        writeFileSync(join(project, "src/save.ts"), SAVE_TS);
        const withMarks = snapshot(project);
        const g3 = oldCli("generate");
        check(
          `[${oldVersion}] 3 ${oldVersion} on unassigned marks: exits 0 and changes no file (it does not know marks)`,
          g3.status === 0 && same(withMarks, snapshot(project)),
          g3.stdout + g3.stderr,
        );

        // 4
        const g4 = newCli("generate");
        const codes4 = activeCodes(registry(project));
        check(
          `[${oldVersion}] 4 the new CLI assigns the marks' codes`,
          g4.status === 0 && Object.keys(codes4).length === 5,
          g4.stdout + g4.stderr,
        );
        check(
          `[${oldVersion}] 4 every code from before is unchanged`,
          Object.entries(codes1).every(([c, v]) => codes4[c] === v),
        );
        const saved = readFileSync(join(project, "src/save.ts"), "utf8");
        check(
          `[${oldVersion}] 4 the brackets survive and the codes are written after them`,
          /callsign:failure\[user-facing\] APP-[0-9A-F]{8} Save failed/.test(saved) &&
            /callsign:failure\[internal\] APP-[0-9A-F]{8} Sync failed/.test(saved),
        );
        check(
          `[${oldVersion}] 4 registry is schemaVersion 2 only because it now holds failure sites`,
          registry(project).schemaVersion === 2,
        );
        check(
          `[${oldVersion}] 4 running generate again changes nothing`,
          (() => {
            const before = snapshot(project);
            newCli("generate");
            return same(before, snapshot(project));
          })(),
        );

        // 5
        const annotated = snapshot(project);
        const c5 = oldCli("check");
        const g5 = oldCli("generate");
        check(
          `[${oldVersion}] 5 ${oldVersion} refuses a project with failure annotations (check fails)`,
          c5.status !== 0 && /schemaVersion is 2/.test(c5.stdout + c5.stderr),
          c5.stdout + c5.stderr,
        );
        check(
          `[${oldVersion}] 5 ${oldVersion} generate exits non-zero and says to upgrade`,
          g5.status !== 0 && /upgrade Callsign/.test(g5.stdout + g5.stderr),
          g5.stdout + g5.stderr,
        );
        check(`[${oldVersion}] 5 ${oldVersion} changed no file`, same(annotated, snapshot(project)));

        // 6
        const c6 = newCli("check");
        const e6 = newCli("exposure", "--json");
        check(
          `[${oldVersion}] 6 the new CLI still passes check and runs exposure`,
          c6.status === 0 && e6.status === 0 && JSON.parse(e6.stdout).summary.failureAnnotations === 2,
          c6.stdout + c6.stderr + e6.stdout,
        );
      } else {
        // 1: old CLI (0.6.0+) creates a schemaVersion 2 project with both throws and failure marks
        writeFileSync(join(project, "src/save.ts"), SAVE_TS);
        const g1 = oldCli("generate");
        check(
          `[${oldVersion}] 1 ${oldVersion} codes both throws and failure marks`,
          g1.status === 0 && Object.keys(registry(project).errors).length === 5,
          g1.stderr + g1.stdout,
        );
        const saved1 = readFileSync(join(project, "src/save.ts"), "utf8");
        check(
          `[${oldVersion}] 1 ${oldVersion} preserves brackets and assigns failure mark codes`,
          /callsign:failure\[user-facing\] APP-[0-9A-F]{8} Save failed/.test(saved1) &&
            /callsign:failure\[internal\] APP-[0-9A-F]{8} Sync failed/.test(saved1),
        );
        check(`[${oldVersion}] 1 ${oldVersion} registry is schemaVersion 2`, registry(project).schemaVersion === 2);
        const afterOld = snapshot(project);
        const codes1 = activeCodes(registry(project));
        const regBytes1 = readFileSync(join(project, ".callsign/errors.json"));

        // 2: new CLI accepts the schemaVersion 2 project without modifying any code, mark, or registry byte
        const c2 = newCli("check");
        const g2 = newCli("generate");
        check(
          `[${oldVersion}] 2 the new CLI accepts the existing schemaVersion 2 project`,
          c2.status === 0 && g2.status === 0,
          c2.stdout + c2.stderr + g2.stdout + g2.stderr,
        );
        check(
          `[${oldVersion}] 2 upgrading changes no file: every code, mark, and registry byte is unchanged`,
          same(afterOld, snapshot(project)),
        );
        check(
          `[${oldVersion}] 2 registry bytes are identical after upgrade`,
          regBytes1.equals(readFileSync(join(project, ".callsign/errors.json"))),
        );
        const codes2 = activeCodes(registry(project));
        check(
          `[${oldVersion}] 2 every code and mark from ${oldVersion} is unchanged`,
          Object.entries(codes1).every(([c, v]) => codes2[c] === v),
        );

        // 3: adding a new failure mark after upgrade preserves all existing codes and schemaVersion 2
        writeFileSync(
          join(project, "src/audit.ts"),
          `export function audit() {\n  try {\n    run();\n  } catch {\n    // callsign:failure[internal] Audit failed\n    return false;\n  }\n}\n`,
        );
        const g3 = newCli("generate");
        const codes3 = activeCodes(registry(project));
        check(
          `[${oldVersion}] 3 the new CLI assigns the added failure mark's code`,
          g3.status === 0 && Object.keys(codes3).length === 6,
          g3.stdout + g3.stderr,
        );
        check(
          `[${oldVersion}] 3 every code from ${oldVersion} remains unchanged after new mark`,
          Object.entries(codes1).every(([c, v]) => codes3[c] === v),
        );
        check(`[${oldVersion}] 3 registry remains schemaVersion 2`, registry(project).schemaVersion === 2);
        check(
          `[${oldVersion}] 3 running generate again changes nothing`,
          (() => {
            const before = snapshot(project);
            newCli("generate");
            return same(before, snapshot(project));
          })(),
        );

        // 4: new CLI passes check and exposure with all failure marks
        const c4 = newCli("check");
        const e4 = newCli("exposure", "--json");
        check(
          `[${oldVersion}] 4 the new CLI passes check and reports all failure annotations`,
          c4.status === 0 && e4.status === 0 && JSON.parse(e4.stdout).summary.failureAnnotations === 3,
          c4.stdout + c4.stderr + e4.stdout,
        );
      }
    }
  } finally {
    if (!args.keep) rmSync(work, { recursive: true, force: true });
    else console.log(`\nKept ${work}`);
  }
  console.log(
    failures === 0
      ? `\nAll upgrade checks passed (${oldVersions.join(", ")} -> ${newVersion}).`
      : `\n${failures} check(s) failed.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  await main();
}
