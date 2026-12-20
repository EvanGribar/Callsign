import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { isSupportedNodeVersion as actionSupportsNode } from "../../action/run.mjs";

const repo = resolve(import.meta.dirname, "../..");
const INF = [Infinity, 0, 0];

function cmpVersion(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function parseVersionToken(raw) {
  const cleaned = raw.trim().replace(/^v/, "");
  if (cleaned === "*" || cleaned.toLowerCase() === "x") {
    return { major: null, minor: null, patch: null, parts: 0 };
  }
  const m = /^(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?(?:[-+].*)?$/.exec(cleaned);
  if (!m) throw new Error(`Unsupported semver token: "${raw}"`);
  const parsePart = (p) => (p == null || p === "*" || p.toLowerCase() === "x" ? null : Number(p));
  const major = Number(m[1]);
  const minor = parsePart(m[2]);
  const patch = parsePart(m[3]);
  const parts = patch !== null ? 3 : minor !== null ? 2 : 1;
  return { major, minor, patch, parts };
}

function comparatorToInterval(token) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token.trim());
  if (!m) throw new Error(`Unsupported comparator: "${token}"`);
  const op = m[1] || "";
  const v = parseVersionToken(m[2]);

  if (v.parts === 0) return [[0, 0, 0], INF];
  const lo = [v.major, v.minor ?? 0, v.patch ?? 0];

  if (op === ">=") return [lo, INF];
  if (op === ">") {
    if (v.parts === 1) return [[v.major + 1, 0, 0], INF];
    if (v.parts === 2) return [[v.major, v.minor + 1, 0], INF];
    return [[v.major, v.minor, v.patch + 1], INF];
  }
  if (op === "<") return [[0, 0, 0], lo];
  if (op === "<=") {
    if (v.parts === 1)
      return [
        [0, 0, 0],
        [v.major + 1, 0, 0],
      ];
    if (v.parts === 2)
      return [
        [0, 0, 0],
        [v.major, v.minor + 1, 0],
      ];
    return [
      [0, 0, 0],
      [v.major, v.minor, v.patch + 1],
    ];
  }
  if (op === "^") {
    if (v.major > 0) return [lo, [v.major + 1, 0, 0]];
    if ((v.minor ?? 0) > 0) return [lo, [0, v.minor + 1, 0]];
    return [lo, [0, 0, (v.patch ?? 0) + 1]];
  }
  if (op === "~") {
    if (v.parts === 1) return [lo, [v.major + 1, 0, 0]];
    return [lo, [v.major, v.minor + 1, 0]];
  }
  // Exact or wildcard (e.g. "22.x", "22", "=22.18.0")
  if (v.parts === 1) return [lo, [v.major + 1, 0, 0]];
  if (v.parts === 2) return [lo, [v.major, v.minor + 1, 0]];
  return [lo, [v.major, v.minor, v.patch + 1]];
}

function normalizeIntervals(intervals) {
  const nonEmpty = intervals.filter(([a, b]) => cmpVersion(a, b) < 0);
  nonEmpty.sort((x, y) => cmpVersion(x[0], y[0]) || cmpVersion(x[1], y[1]));
  const merged = [];
  for (const [lo, hi] of nonEmpty) {
    if (merged.length === 0 || cmpVersion(merged[merged.length - 1][1], lo) < 0) {
      merged.push([lo, hi]);
    } else if (cmpVersion(merged[merged.length - 1][1], hi) < 0) {
      merged[merged.length - 1][1] = hi;
    }
  }
  return merged;
}

/** Parses a semver range string into a normalized union of half-open [low, high) intervals. */
function parseRange(rangeStr) {
  const branches = String(rangeStr).split("||");
  const intervals = [];
  for (const rawBranch of branches) {
    // Collapse whitespace after operators (e.g. ">= 4" -> ">=4") before splitting comparators.
    const branch = rawBranch.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/g, "$1");
    if (!branch) continue;
    let lo = [0, 0, 0];
    let hi = INF;
    for (const token of branch.split(/\s+/)) {
      const [cLo, cHi] = comparatorToInterval(token);
      if (cmpVersion(cLo, lo) > 0) lo = cLo;
      if (cmpVersion(cHi, hi) < 0) hi = cHi;
    }
    if (cmpVersion(lo, hi) < 0) intervals.push([lo, hi]);
  }
  return normalizeIntervals(intervals);
}

/** Returns true iff every version in `subRange` is also accepted by `superRange`. */
function isRangeSubset(subRange, superRange) {
  const sub = parseRange(subRange);
  const sup = parseRange(superRange);
  assert.ok(sub.length > 0, `empty range: ${subRange}`);
  assert.ok(sup.length > 0, `empty range: ${superRange}`);
  return sub.every(([aLo, aHi]) => sup.some(([bLo, bHi]) => cmpVersion(bLo, aLo) <= 0 && cmpVersion(aHi, bHi) <= 0));
}

function satisfiesRange(version, rangeStr) {
  const v = parseVersionToken(version);
  const tuple = [v.major, v.minor ?? 0, v.patch ?? 0];
  return parseRange(rangeStr).some(([lo, hi]) => cmpVersion(lo, tuple) <= 0 && cmpVersion(tuple, hi) < 0);
}

/** Walks all installed transitive production dependencies starting from `startDir`. */
function collectProductionDeps(startDir) {
  const seen = new Set();
  const deps = [];

  function walk(pkgDir, isRoot) {
    const realDir = realpathSync(pkgDir);
    const pkgPath = join(realDir, "package.json");
    if (!existsSync(pkgPath) || seen.has(pkgPath)) return;
    seen.add(pkgPath);

    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (!isRoot) {
      deps.push({ name: pkg.name, version: pkg.version, nodeEngine: pkg.engines?.node ?? null });
    }

    for (const depName of Object.keys(pkg.dependencies ?? {})) {
      let current = realDir;
      let resolvedDir = null;
      for (;;) {
        const candidate = join(current, "node_modules", depName);
        if (existsSync(join(candidate, "package.json"))) {
          resolvedDir = candidate;
          break;
        }
        const parent = dirname(current);
        if (parent === current) break;
        current = parent;
      }
      assert.ok(resolvedDir, `Could not resolve installed production dependency "${depName}" from ${pkg.name}`);
      walk(resolvedDir, false);
    }
  }

  walk(startDir, true);
  return deps;
}

function loadInstallerNodeCheck() {
  const text = readFileSync(join(repo, "scripts/install-template.mjs"), "utf8");
  const start = text.indexOf("// installer-pure-helpers:start");
  const end = text.indexOf("// installer-pure-helpers:end");
  assert.ok(start !== -1 && end > start, "pure helper markers present in scripts/install-template.mjs");
  return new Function(`${text.slice(start, end)}\nreturn isSupportedNodeVersion;`)();
}

describe("Node.js engine compatibility", () => {
  it("evaluates semver engine range subset relationships accurately", () => {
    assert.equal(isRangeSubset(">=22.12", "^22.18.0 || >=24.11.0"), false);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", "^22.18.0 || >=24.11.0"), true);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", ">=22.12.0"), true);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", ">= 4"), true);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", ">=12.0.0"), true);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", "^22.19.0 || >=24.11.0"), false);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", "^22.18.0 || >=24.12.0"), false);
    assert.equal(isRangeSubset("^22.18.0 || >=24.11.0", ">=24.11.0"), false);
  });

  it("aligns root and @callsign/cli engines.node with all installed CLI production dependencies", () => {
    const rootPkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const cliPkg = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8"));

    assert.ok(
      typeof cliPkg.engines?.node === "string" && cliPkg.engines.node.length > 0,
      "packages/cli/package.json must declare engines.node",
    );
    assert.equal(
      rootPkg.engines?.node,
      cliPkg.engines.node,
      "root package.json engines.node must match packages/cli/package.json",
    );

    const deps = collectProductionDeps(join(repo, "packages/cli"));
    assert.ok(deps.length > 0, "expected @callsign/cli to have installed production dependencies");
    assert.ok(
      deps.some((d) => d.name === "@babel/parser"),
      "expected @babel/parser in @callsign/cli production dependencies",
    );

    const conflicts = [];
    for (const dep of deps) {
      if (!dep.nodeEngine) continue;
      if (!isRangeSubset(cliPkg.engines.node, dep.nodeEngine)) {
        conflicts.push(
          `${dep.name}@${dep.version} requires "${dep.nodeEngine}", which is not satisfied by @callsign/cli engines.node "${cliPkg.engines.node}"`,
        );
      }
    }
    assert.deepEqual(conflicts, [], `Node engine conflicts found:\n${conflicts.join("\n")}`);
  });

  it("keeps runtime guards in action/run.mjs and scripts/install-template.mjs aligned with packages/cli engines.node", () => {
    const cliPkg = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8"));
    const range = cliPkg.engines.node;
    const installerSupportsNode = loadInstallerNodeCheck();

    const versions = [
      "21.7.3",
      "22.11.0",
      "22.12.0",
      "22.17.9",
      "22.18.0",
      "22.23.5",
      "23.0.0",
      "23.11.0",
      "24.0.0",
      "24.10.9",
      "24.11.0",
      "24.12.0",
      "25.0.0",
    ];
    for (const version of versions) {
      const expected = satisfiesRange(version, range);
      assert.equal(actionSupportsNode(version), expected, `action/run.mjs mismatch for Node ${version}`);
      assert.equal(
        installerSupportsNode(version),
        expected,
        `scripts/install-template.mjs mismatch for Node ${version}`,
      );
    }
  });
});
