import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import {
  checkAll,
  checkBenchmarkSchedule,
  checkBenchmarksSummary,
  checkCliScaleReadme,
  checkFailureCandidatesDoc,
  checkRuntimeDoc,
  classifyCronSchedule,
} from "../check-benchmark-docs.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");

const FIXTURE_FILES = [
  "docs/runtime.md",
  "benchmark/runtime/results/report.md",
  "BENCHMARKS.md",
  "benchmark/runtime/results/windows-1.json",
  "benchmark/runtime/results/windows-2.json",
  "benchmark/runtime/results/windows-3.json",
  "docs/failure-candidates.md",
  "benchmark/failures/results/results.json",
  "benchmark/cli-scale/README.md",
  "benchmark/compat/README.md",
  "benchmark/README.md",
  ".github/workflows/compat.yml",
];

function withTempFixture(fn) {
  const dir = mkdtempSync(join(tmpdir(), "callsign-bench-docs-"));
  try {
    for (const rel of FIXTURE_FILES) {
      const src = join(repoRoot, rel);
      const dst = join(dir, rel);
      cpSync(src, dst, { recursive: false, force: true });
    }
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function replaceInFile(dir, rel, search, replacement) {
  const full = join(dir, rel);
  const text = readFileSync(full, "utf8");
  assert.ok(text.includes(search), `Expected to find "${search}" in ${rel}`);
  writeFileSync(full, text.replace(search, replacement), "utf8");
}

describe("check-benchmark-docs", () => {
  it("passes on this repository's synced benchmark docs in under one second", () => {
    const start = performance.now();
    const { checks, problems } = checkAll(repoRoot);
    const elapsedMs = performance.now() - start;
    assert.equal(checks, 5);
    assert.deepEqual(problems, []);
    assert.ok(elapsedMs < 1000, `expected < 1000ms, got ${elapsedMs.toFixed(1)}ms`);
  });

  it("allows harmless prose edits outside checked values", () => {
    withTempFixture((dir) => {
      replaceInFile(
        dir,
        "docs/runtime.md",
        "and errors are the rare path.",
        "and errors happen only on the unhappy path.",
      );
      replaceInFile(
        dir,
        "BENCHMARKS.md",
        "Short timings\ncan fall below the measurement noise.",
        "Very short timings\nmay fall within measurement noise.",
      );
      replaceInFile(
        dir,
        "docs/failure-candidates.md",
        "Confidence does not yet predict precision",
        "Confidence levels are still experimental",
      );
      assert.deepEqual(checkAll(dir).problems, []);
    });
  });

  it("fails when docs/runtime.md has stale bundle sizes, timings, or Node version", () => {
    withTempFixture((dir) => {
      replaceInFile(dir, "docs/runtime.md", "| 1.9 to 2.0 KB |", "| 1.3 KB |");
      replaceInFile(dir, "docs/runtime.md", "| 2.3 KB |", "| 1.6 KB |");
      replaceInFile(dir, "docs/runtime.md", "Node 24.13.0", "Node 22");
      replaceInFile(dir, "docs/runtime.md", "add 0.3 to 2.3 KB gzipped", "stay under 2 KB gzipped");
      replaceInFile(dir, "docs/runtime.md", "| 142 ns |", "| about 70 ns |");

      const problems = checkRuntimeDoc(dir).join("\n");
      assert.match(problems, /docs\/runtime\.md.*Node 24\.13\.0/);
      assert.match(problems, /docs\/runtime\.md.*under 2 KB/);
      assert.match(problems, /docs\/runtime\.md.*1\.9 to 2\.0 KB/);
      assert.match(problems, /docs\/runtime\.md.*2\.3 KB/);
      assert.match(problems, /docs\/runtime\.md.*142 ns/);
    });
  });

  it("fails when BENCHMARKS.md has drifted run 3 median or negative round count", () => {
    withTempFixture((dir) => {
      replaceInFile(dir, "BENCHMARKS.md", "740 ns", "428 ns");
      replaceInFile(dir, "BENCHMARKS.md", "5, 4 and 0 of 21", "5, 4 and 2 of 21");

      const problems = checkBenchmarksSummary(dir).join("\n");
      assert.match(problems, /BENCHMARKS\.md.*787, 698 and 740 ns/);
      assert.match(problems, /BENCHMARKS\.md.*5, 4 and 0 of 21/);
    });
  });

  it("fails when docs/failure-candidates.md has stale precision or omits the low bucket", () => {
    withTempFixture((dir) => {
      replaceInFile(dir, "docs/failure-candidates.md", "**60.5%** (26 of 43)", "**61%** (25 of 41)");
      replaceInFile(dir, "docs/failure-candidates.md", ", low 1 of 2", "");

      const problems = checkFailureCandidatesDoc(dir).join("\n");
      assert.match(problems, /docs\/failure-candidates\.md.*60\.5%.*26 of 43/);
      assert.match(problems, /docs\/failure-candidates\.md.*low 1 of 2/);
    });
  });

  it("fails when benchmark/cli-scale/README.md has drifted Next.js counts", () => {
    withTempFixture((dir) => {
      replaceInFile(
        dir,
        "benchmark/cli-scale/README.md",
        "Next.js has 1,303 throws and 1,077 identified sites",
        "Next.js is about 25k locations",
      );

      const problems = checkCliScaleReadme(dir).join("\n");
      assert.match(problems, /benchmark\/cli-scale\/README\.md.*1,303 throws.*1,077 identified sites/);
    });
  });

  it("fails when benchmark/README.md contradicts .github/workflows/compat.yml schedule", () => {
    withTempFixture((dir) => {
      replaceInFile(dir, "benchmark/README.md", "yes (monthly workflow)", "yes (nightly workflow)");
      const problems = checkBenchmarkSchedule(dir).join("\n");
      assert.match(problems, /benchmark\/README\.md.*monthly.*17 6 1 \* \*/);
    });

    withTempFixture((dir) => {
      replaceInFile(dir, ".github/workflows/compat.yml", 'cron: "17 6 1 * *"', 'cron: "17 6 * * *"');
      const problems = checkBenchmarkSchedule(dir).join("\n");
      assert.match(problems, /benchmark\/README\.md.*nightly.*17 6 \* \* \*/);
    });
  });

  it("classifies standard cron schedules", () => {
    assert.equal(classifyCronSchedule("17 6 1 * *"), "monthly");
    assert.equal(classifyCronSchedule("0 3 * * *"), "nightly");
    assert.equal(classifyCronSchedule("0 3 * * 1"), "weekly");
    assert.equal(classifyCronSchedule("invalid"), null);
  });
});
