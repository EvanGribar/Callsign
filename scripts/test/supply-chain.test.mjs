import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { checkAll, checkWorkflow } from "../check-workflows.mjs";
import { buildSbom, lockfileHashes, purl } from "../sbom.mjs";
import { buildShrinkwrap, lockfileIntegrity } from "../shrinkwrap.mjs";

const SHA = "a".repeat(40);
const B64 = Buffer.alloc(64, 1).toString("base64"); // 64 bytes -> 128 hex chars
const lock = `packages:

  '@scope/b@2.0.0':
    resolution: {integrity: sha512-${B64}}
    engines: {node: '>=18'}

  a@1.0.0:
    resolution: {integrity: sha512-${B64}}

snapshots:

  a@1.0.0: {}
`;

describe("lockfile parsing on a CRLF checkout", () => {
  const crlf = lock.replace(/\n/g, "\r\n");
  it("reads the same integrity and hashes as the LF lockfile", () => {
    assert.deepEqual([...lockfileIntegrity(crlf)], [...lockfileIntegrity(lock)]);
    assert.equal(lockfileIntegrity(crlf).size, 2);
    assert.deepEqual([...lockfileHashes(crlf)], [...lockfileHashes(lock)]);
    assert.equal(lockfileHashes(crlf).size, 2);
  });
});

describe("workflow checks", () => {
  it("accepts a pinned, least-privilege workflow", () => {
    const ok = `name: x\non: push\npermissions:\n  contents: read\njobs:\n  j:\n    steps:\n      - uses: actions/checkout@${SHA} # v4\n      - uses: ./local\n      - run: echo "$X"\n        env:\n          X: \${{ github.event.pull_request.title }}\n`;
    assert.deepEqual(checkWorkflow("w.yml", ok), []);
  });
  it("rejects tag-pinned actions", () => {
    assert.match(checkWorkflow("w.yml", "permissions: {}\njobs:\n  j:\n    steps:\n      - uses: actions/checkout@v4\n").join("\n"), /not pinned to a full commit SHA/);
  });
  it("rejects a workflow without permissions", () => {
    assert.match(checkWorkflow("w.yml", "on: push\n").join("\n"), /no top-level "permissions:"/);
  });
  it("rejects pull_request_target", () => {
    assert.match(checkWorkflow("w.yml", "permissions: {}\non:\n  pull_request_target:\n").join("\n"), /pull_request_target/);
    assert.match(checkWorkflow("w.yml", "permissions: {}\non: [pull_request_target]\n").join("\n"), /pull_request_target/);
  });
  it("rejects untrusted expressions in run scripts", () => {
    const inline = "permissions: {}\njobs:\n  j:\n    steps:\n      - run: echo ${{ github.head_ref }}\n";
    const block = "permissions: {}\njobs:\n  j:\n    steps:\n      - run: |\n          echo hi\n          echo ${{ github.event.issue.title }}\n";
    assert.match(checkWorkflow("w.yml", inline).join("\n"), /untrusted expression/);
    assert.match(checkWorkflow("w.yml", block).join("\n"), /untrusted expression/);
  });
  it("passes on this repository's workflows", () => {
    const { files, problems } = checkAll(fileURLToPath(new URL("../..", import.meta.url)));
    assert.ok(files >= 4);
    assert.deepEqual(problems, []);
  });
});

describe("SBOM", () => {
  const hashes = lockfileHashes(lock);
  it("reads scoped and unscoped lockfile hashes as hex SHA-512", () => {
    assert.equal(hashes.get("a@1.0.0"), "01".repeat(64));
    assert.equal(hashes.get("@scope/b@2.0.0"), "01".repeat(64));
  });
  it("builds a CycloneDX document with the dependency graph, and is deterministic", () => {
    const deps = { a: { version: "1.0.0", dependencies: { "@scope/b": { version: "2.0.0" } } } };
    const bom = buildSbom({ name: "@callsign/x", version: "1.2.3", license: "MIT" }, deps, hashes, "f".repeat(64));
    assert.equal(bom.bomFormat, "CycloneDX");
    assert.equal(bom.metadata.component.purl, "pkg:npm/%40callsign/x@1.2.3");
    assert.deepEqual(bom.components.map((c) => c.purl), [purl("@scope/b", "2.0.0"), purl("a", "1.0.0")]);
    assert.equal(bom.components[0].hashes[0].alg, "SHA-512");
    assert.deepEqual(bom.dependencies.find((d) => d.ref === purl("a", "1.0.0")).dependsOn, [purl("@scope/b", "2.0.0")]);
    assert.equal(JSON.stringify(bom), JSON.stringify(buildSbom({ name: "@callsign/x", version: "1.2.3", license: "MIT" }, deps, hashes, "f".repeat(64))));
  });
  it("has no components for a dependency-free package", () => {
    assert.deepEqual(buildSbom({ name: "r", version: "1.0.0" }, {}, hashes, "f".repeat(64)).components, []);
  });
});

describe("npm-shrinkwrap.json", () => {
  const integrity = lockfileIntegrity(lock);
  const pkg = { name: "@callsign/x", version: "1.0.0", dependencies: { a: "^1.0.0" } };
  it("is not written for a package without dependencies", () => {
    assert.equal(buildShrinkwrap(pkg, {}, integrity), null);
  });
  it("locks every dependency to a version, URL and SHA-512", () => {
    const deps = { a: { version: "1.0.0", resolved: "https://registry.npmjs.org/a/-/a-1.0.0.tgz", dependencies: { "@scope/b": { version: "2.0.0", resolved: "https://registry.npmjs.org/@scope/b/-/b-2.0.0.tgz" } } } };
    const sw = buildShrinkwrap(pkg, deps, integrity);
    assert.equal(sw.lockfileVersion, 3);
    assert.equal(sw.packages["node_modules/a"].integrity, `sha512-${B64}`);
    assert.deepEqual(sw.packages["node_modules/a"].dependencies, { "@scope/b": "2.0.0" });
    assert.ok(sw.packages["node_modules/@scope/b"].resolved.startsWith("https://registry.npmjs.org/"));
  });
  it("nests a second version of a package instead of replacing the hoisted one", () => {
    const l = lockfileIntegrity(`packages:\n\n  a@1.0.0:\n    resolution: {integrity: sha512-${B64}}\n\n  a@2.0.0:\n    resolution: {integrity: sha512-${B64}}\n\n  c@1.0.0:\n    resolution: {integrity: sha512-${B64}}\n`);
    const deps = {
      a: { version: "1.0.0", resolved: "u/a1" },
      c: { version: "1.0.0", resolved: "u/c", dependencies: { a: { version: "2.0.0", resolved: "u/a2" } } },
    };
    const sw = buildShrinkwrap(pkg, deps, l);
    assert.equal(sw.packages["node_modules/a"].version, "1.0.0");
    assert.equal(sw.packages["node_modules/c/node_modules/a"].version, "2.0.0");
  });
  it("refuses a dependency whose hash is not in the lockfile", () => {
    assert.throws(() => buildShrinkwrap(pkg, { zzz: { version: "9.9.9", resolved: "u" } }, integrity), /no integrity hash for zzz@9.9.9/);
  });
});
