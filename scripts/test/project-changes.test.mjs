import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatMarkdown, projectChanges } from "../project-changes.mjs";

describe("project-changes", () => {
  it("classifies empty diff as none", () => {
    const p = projectChanges([]);
    assert.equal(p.risk, "none");
    assert.equal(p.fileCount, 0);
    assert.deepEqual(p.recommendedVerification, []);
  });

  it("classifies isolated docs and templates as low risk", () => {
    const p = projectChanges(["docs/development.md", ".github/ISSUE_TEMPLATE/goal.yml"]);
    assert.equal(p.risk, "low");
    assert.equal(p.criticalHits.length, 0);
    assert.ok(p.recommendedVerification.includes("pnpm verify"));
  });

  it("flags docs/agents.md as non-low and requires skills:check", () => {
    const p = projectChanges(["docs/agents.md"]);
    assert.equal(p.risk, "routine");
    assert.ok(p.recommendedVerification.includes("pnpm skills:check"));
  });

  it("classifies security boundary, schema, identity, and workflow edits as critical", () => {
    const p = projectChanges([
      "packages/cli/src/boundary.ts",
      "spec/schemas/registry.schema.json",
      "packages/cli/src/ids.ts",
      ".github/workflows/ci.yml",
    ]);
    assert.equal(p.risk, "critical");
    const ids = p.criticalHits.map((h) => h.id);
    assert.deepEqual(ids, ["security-boundary", "registry-schema", "identity-generation"]);
    assert.ok(p.recommendedVerification.includes("node scripts/check-workflows.mjs"));
  });

  it("flags release infrastructure as critical and recommends verify:full for runtime", () => {
    const p = projectChanges(["scripts/pack-release.mjs", "packages/runtime/src/index.ts"]);
    assert.equal(p.risk, "critical");
    assert.ok(p.criticalHits.some((h) => h.id === "release-infra"));
    assert.ok(p.recommendedVerification.includes("pnpm verify:full"));
    assert.ok(p.recommendedVerification.includes("pnpm bench:runtime:check"));
  });

  it("flags security gate scripts and critical tests as critical instead of low", () => {
    const p = projectChanges([
      "packages/cli/test/security.test.ts",
      "packages/cli/test/integrity.test.ts",
      "scripts/check-workflows.mjs",
    ]);
    assert.equal(p.risk, "critical");
    assert.deepEqual(
      p.criticalHits.map((h) => h.id),
      ["security-boundary", "registry-schema"],
    );
  });

  it("normalizes Windows separators and deduplicates sorted paths", () => {
    const p = projectChanges(["docs\\README.md", "./docs/README.md", "AGENTS.md"], { base: "main" });
    assert.deepEqual(p.files, ["AGENTS.md", "docs/README.md"]);
    const md = formatMarkdown(p);
    assert.match(md, /Change Projection \(vs `main`\)/);
    assert.match(md, /Risk classification:\*\* `low`/);
  });
});
