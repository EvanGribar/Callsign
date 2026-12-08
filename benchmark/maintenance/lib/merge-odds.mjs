// How often do two branches that each add one code produce a merge conflict in the registry?
//
// Callsign writes the registry sorted by code, and codes are random, so where a new entry lands
// is random. Two branches conflict when their entries land next to each other. This estimates the
// rate with real `git merge-file` on registries written by Callsign's own serializer, using a
// seeded generator so the numbers are reproducible.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "./workspace.mjs";
import { FIXTURE_DIR } from "../../lib/workspace.mjs";

function rng(seed) {
  let s = BigInt(seed);
  return () => {
    s = (s * 6364136223846793005n + 1442695040888963407n) & 0xffffffffffffffffn;
    return Number(s >> 32n) / 2 ** 32;
  };
}

const hex = (next) => Array.from({ length: 8 }, () => "0123456789ABCDEF"[Math.floor(next() * 16)]).join("");

function entry(i) {
  return { status: "active", file: `src/module${i % 17}.ts`, symbol: `fn${i}`, kind: "Error", message: `Failure ${i}` };
}

export async function estimateMergeConflictRate({ sizes = [32, 100, 500], trials = 300, seed = 7 } = {}) {
  const { serializeRegistry, readRegistry } = await import(pathToFileURL(join(REPO_ROOT, "packages/cli/dist/registry.js")).href);
  const fixture = JSON.parse(readFileSync(join(FIXTURE_DIR, ".callsign/errors.json"), "utf8"));
  const dir = mkdtempSync(join(tmpdir(), "callsign-merge-odds-"));
  const next = rng(seed);
  const results = [];
  try {
    for (const size of sizes) {
      let conflicts = 0;
      let combined = 0;
      for (let t = 0; t < trials; t++) {
        let errors;
        if (size === Object.keys(fixture.errors).length) errors = { ...fixture.errors };
        else {
          errors = {};
          for (let i = 0; i < size; i++) errors[`SHOP-${hex(next)}`] = entry(i);
        }
        const base = { schemaVersion: 1, namespace: "SHOP", errors };
        const ours = { ...base, errors: { ...errors, [`SHOP-${hex(next)}`]: entry(size + 1) } };
        const theirs = { ...base, errors: { ...errors, [`SHOP-${hex(next)}`]: entry(size + 2) } };
        writeFileSync(join(dir, "base"), serializeRegistry(base));
        writeFileSync(join(dir, "ours"), serializeRegistry(ours));
        writeFileSync(join(dir, "theirs"), serializeRegistry(theirs));
        const r = spawnSync("git", ["merge-file", "-p", "--quiet", join(dir, "ours"), join(dir, "base"), join(dir, "theirs")], { encoding: "utf8" });
        if (r.status === 0) continue;
        conflicts++;
        // What `callsign generate` reads from the conflicted file: both sides combined, every code kept.
        writeFileSync(join(dir, "conflicted"), r.stdout);
        const read = readRegistry(join(dir, "conflicted"));
        const want = new Set([...Object.keys(ours.errors), ...Object.keys(theirs.errors)]);
        const got = Object.keys(read.registry.errors);
        if (read.conflicted && got.length === want.size && got.every((c) => want.has(c))) combined++;
      }
      results.push({ entries: size, trials, conflicts, combined, rate: Math.round((conflicts / trials) * 1000) / 1000 });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return results;
}
