import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { gzipSync, inflateRawSync } from "node:zlib";
import { collectThirdPartyLicenses, stripRuntimeDependencies } from "../bundle-cli.mjs";
import { checkAll, checkWorkflow } from "../check-workflows.mjs";
import { buildPythonWheel, readPythonVersion, wheelFilename } from "../python-wheel.mjs";
import { buildSbom, formatLicense, lockfileHashes, purl, pypiPurl, sbomForPythonWheel } from "../sbom.mjs";
import { validateTarballSourceMaps, validateTarballSourceMapsBuffer } from "../tarball-sourcemaps.mjs";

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
  it("reads the same hashes as the LF lockfile", () => {
    assert.deepEqual([...lockfileHashes(crlf)], [...lockfileHashes(lock)]);
    assert.equal(lockfileHashes(crlf).size, 2);
  });
});

describe("workflow checks", () => {
  it("accepts a pinned, least-privilege workflow", () => {
    const ok = `name: x\non: push\npermissions:\n  contents: read\nconcurrency:\n  group: ci\n  cancel-in-progress: false\njobs:\n  j:\n    timeout-minutes: 10\n    steps:\n      - uses: actions/checkout@${SHA} # v4\n        with:\n          persist-credentials: false\n      - uses: ./local\n      - run: echo "$X"\n        env:\n          X: \${{ github.event.pull_request.title }}\n`;
    assert.deepEqual(checkWorkflow("w.yml", ok), []);
  });
  it("requires persist-credentials: false on actions/checkout steps", () => {
    const base =
      "name: x\non: push\npermissions:\n  contents: read\nconcurrency:\n  group: ci\n  cancel-in-progress: false\njobs:\n  j:\n    timeout-minutes: 10\n    steps:\n";
    const missingWith = `${base}      - uses: actions/checkout@${SHA}\n`;
    const missingKey = `${base}      - uses: actions/checkout@${SHA}\n        with:\n          fetch-depth: 0\n`;
    const explicitTrue = `${base}      - uses: actions/checkout@${SHA}\n        with:\n          persist-credentials: true\n`;
    const otherStepOnly = `${base}      - uses: actions/checkout@${SHA}\n      - uses: ./local\n        with:\n          persist-credentials: false\n`;
    const validMultiLine = `${base}      - name: Checkout\n        uses: actions/checkout@${SHA}\n        with:\n          fetch-depth: 0\n          persist-credentials: false # do not write token\n          ref: main\n`;
    assert.match(checkWorkflow("w.yml", missingWith).join("\n"), /w\.yml:12:.*persist-credentials: false/);
    assert.match(checkWorkflow("w.yml", missingKey).join("\n"), /w\.yml:12:.*persist-credentials: false/);
    assert.match(checkWorkflow("w.yml", explicitTrue).join("\n"), /w\.yml:12:.*persist-credentials: false/);
    assert.match(checkWorkflow("w.yml", otherStepOnly).join("\n"), /w\.yml:12:.*persist-credentials: false/);
    assert.deepEqual(checkWorkflow("w.yml", validMultiLine), []);
  });
  it("requires explicit concurrency and a timeout per runner job", () => {
    const workflow =
      "permissions: {}\njobs:\n  a:\n    timeout-minutes: 5\n  b:\n    steps:\n      - timeout-minutes: 5\n  c:\n    uses: ./local.yml";
    const errors = checkWorkflow("w.yml", workflow).join("\n");
    assert.match(errors, /concurrency: group/);
    assert.match(errors, /concurrency: cancel-in-progress/);
    assert.match(errors, /timeout-minutes for b/);
    assert.doesNotMatch(errors, /timeout-minutes for [ac]/);
  });
  it("rejects tag-pinned actions", () => {
    assert.match(
      checkWorkflow("w.yml", "permissions: {}\njobs:\n  j:\n    steps:\n      - uses: actions/checkout@v4\n").join(
        "\n",
      ),
      /not pinned to a full commit SHA/,
    );
  });
  it("rejects a workflow without permissions", () => {
    assert.match(checkWorkflow("w.yml", "on: push\n").join("\n"), /no top-level "permissions:"/);
  });
  it("rejects pull_request_target", () => {
    assert.match(
      checkWorkflow("w.yml", "permissions: {}\non:\n  pull_request_target:\n").join("\n"),
      /pull_request_target/,
    );
    assert.match(
      checkWorkflow("w.yml", "permissions: {}\non: [pull_request_target]\n").join("\n"),
      /pull_request_target/,
    );
  });
  it("rejects untrusted expressions in run scripts", () => {
    const inline = "permissions: {}\njobs:\n  j:\n    steps:\n      - run: echo ${{ github.head_ref }}\n";
    const block =
      "permissions: {}\njobs:\n  j:\n    steps:\n      - run: |\n          echo hi\n          echo ${{ github.event.issue.title }}\n";
    assert.match(checkWorkflow("w.yml", inline).join("\n"), /untrusted expression/);
    assert.match(checkWorkflow("w.yml", block).join("\n"), /untrusted expression/);
  });
  it("requires github.ref_name when concurrency.group combines inputs.* with push tag and workflow_call triggers", () => {
    const base = (group) =>
      `permissions:\n  contents: read\non:\n  push:\n    tags: ["v*.*.*"]\n  workflow_call:\n    inputs:\n      tag:\n        required: true\n        type: string\nconcurrency:\n  group: ${group}\n  cancel-in-progress: false\njobs:\n  j:\n    timeout-minutes: 10\n    steps:\n      - run: echo ok\n`;
    assert.match(
      checkWorkflow("release.yml", base("release-${{ inputs.tag || github.ref }}")).join("\n"),
      /github\.ref_name/,
    );
    assert.deepEqual(checkWorkflow("release.yml", base("release-${{ inputs.tag || github.ref_name }}")), []);
  });
  it("passes on this repository's workflows", () => {
    const { files, problems } = checkAll(resolve(import.meta.dirname, "../.."));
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
    assert.deepEqual(
      bom.components.map((c) => c.purl),
      [purl("@scope/b", "2.0.0"), purl("a", "1.0.0")],
    );
    assert.equal(bom.components[0].hashes[0].alg, "SHA-512");
    assert.deepEqual(bom.dependencies.find((d) => d.ref === purl("a", "1.0.0")).dependsOn, [purl("@scope/b", "2.0.0")]);
    assert.equal(
      JSON.stringify(bom),
      JSON.stringify(
        buildSbom({ name: "@callsign/x", version: "1.2.3", license: "MIT" }, deps, hashes, "f".repeat(64)),
      ),
    );
  });
  it("has no components for a dependency-free package", () => {
    assert.deepEqual(buildSbom({ name: "r", version: "1.0.0" }, {}, hashes, "f".repeat(64)).components, []);
  });
  it("maps single SPDX IDs, compound SPDX expressions, and non-SPDX text accurately", () => {
    assert.deepEqual(formatLicense("MIT"), { license: { id: "MIT" } });
    assert.deepEqual(formatLicense("Apache-2.0"), { license: { id: "Apache-2.0" } });
    assert.deepEqual(formatLicense("BSD-3-Clause"), { license: { id: "BSD-3-Clause" } });
    assert.deepEqual(formatLicense("(MIT OR Apache-2.0)"), { expression: "(MIT OR Apache-2.0)" });
    assert.deepEqual(formatLicense("MIT OR Apache-2.0"), { expression: "MIT OR Apache-2.0" });
    assert.deepEqual(formatLicense("Apache-2.0 WITH LLVM-exception"), { expression: "Apache-2.0 WITH LLVM-exception" });
    assert.deepEqual(formatLicense("SEE LICENSE IN LICENSE.md"), { license: { name: "SEE LICENSE IN LICENSE.md" } });
    assert.deepEqual(formatLicense("UNLICENSED"), { license: { name: "UNLICENSED" } });
    assert.deepEqual(formatLicense("Proprietary"), { license: { name: "Proprietary" } });
    assert.deepEqual(formatLicense("MIT License"), { license: { name: "MIT License" } });
    assert.equal(formatLicense("   "), undefined);

    const deps = {
      a: { version: "1.0.0", path: "/dep/a" },
      "@scope/b": { version: "2.0.0", path: "/dep/b" },
    };
    const licenseByPath = {
      "/dep/a": "(MIT OR Apache-2.0)",
      "/dep/b": "SEE LICENSE IN LICENSE.md",
    };
    const bom = buildSbom(
      { name: "@callsign/x", version: "1.2.3", license: "MIT AND ISC" },
      deps,
      hashes,
      "f".repeat(64),
      (p) => licenseByPath[p],
    );
    assert.deepEqual(bom.metadata.component.licenses, [{ expression: "MIT AND ISC" }]);
    const compA = bom.components.find((c) => c.name === "a");
    const compB = bom.components.find((c) => c.name === "@scope/b");
    assert.deepEqual(compA.licenses, [{ expression: "(MIT OR Apache-2.0)" }]);
    assert.deepEqual(compB.licenses, [{ license: { name: "SEE LICENSE IN LICENSE.md" } }]);
  });
  it("builds a deterministic CycloneDX 1.5 SBOM for the Python wheel", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const version = readPythonVersion(repoRoot);
    const dir = mkdtempSync(join(tmpdir(), "callsign-py-sbom-"));
    try {
      const wheelBytes = buildPythonWheel(repoRoot, version);
      const wheelPath = join(dir, wheelFilename(version));
      writeFileSync(wheelPath, wheelBytes);
      const expectedSha = createHash("sha256").update(wheelBytes).digest("hex");

      const bomA = sbomForPythonWheel(repoRoot, wheelPath);
      const bomB = sbomForPythonWheel(repoRoot, wheelPath);
      assert.equal(JSON.stringify(bomA), JSON.stringify(bomB));
      assert.equal(bomA.bomFormat, "CycloneDX");
      assert.equal(bomA.specVersion, "1.5");
      assert.equal(bomA.metadata.component.name, "callsign-runtime");
      assert.equal(bomA.metadata.component.version, version);
      assert.equal(bomA.metadata.component.purl, pypiPurl("callsign-runtime", version));
      assert.equal(bomA.metadata.component.purl, `pkg:pypi/callsign-runtime@${version}`);
      assert.deepEqual(bomA.metadata.component.licenses, [{ license: { id: "MIT" } }]);
      assert.deepEqual(bomA.metadata.component.hashes, [{ alg: "SHA-256", content: expectedSha }]);
      assert.deepEqual(bomA.components, []);
      assert.deepEqual(bomA.dependencies, [{ ref: `pkg:pypi/callsign-runtime@${version}`, dependsOn: [] }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release notes", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const script = join(repoRoot, "scripts/release-notes.mjs");
  const version = JSON.parse(readFileSync(join(repoRoot, "packages/cli/package.json"), "utf8")).version;
  const tag = `v${version}`;

  it("documents installer, JS tarballs, Python wheel, Go submodule, and verification snippets", () => {
    const out = execFileSync(process.execPath, [script, tag], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: "" },
    });
    const base = `https://github.com/EvanGribar/Callsign/releases/download/${tag}`;
    assert.match(out, new RegExp(`curl -fsSLO ${base}/callsign-install\\.mjs`));
    assert.match(out, /node callsign-install\.mjs --namespace APP/);
    assert.match(out, new RegExp(`npm install ${base}/callsign-runtime-${version}\\.tgz`));
    assert.match(out, new RegExp(`npm install --save-dev ${base}/callsign-cli-${version}\\.tgz`));
    assert.match(out, new RegExp(`pip install ${base}/${wheelFilename(version)}`));
    assert.match(out, new RegExp(`go get github\\.com/EvanGribar/Callsign/runtimes/go/callsign@${tag}`));
    assert.match(out, /`pnpm add`/);
    assert.match(out, /`SHA256SUMS`/);
    assert.match(out, /gh attestation verify <file> --repo EvanGribar\/Callsign/);
    assert.match(out, /\*\.cdx\.json/);
  });

  it("propagates GITHUB_REPOSITORY into installer, wheel, tarball, and Go module snippets", () => {
    const fork = "acme-corp/Callsign";
    const out = execFileSync(process.execPath, [script, tag], {
      cwd: repoRoot,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REPOSITORY: fork },
    });
    const base = `https://github.com/${fork}/releases/download/${tag}`;
    assert.match(out, new RegExp(`curl -fsSLO ${base}/callsign-install\\.mjs`));
    assert.match(out, new RegExp(`npm install ${base}/callsign-runtime-${version}\\.tgz`));
    assert.match(out, new RegExp(`npm install --save-dev ${base}/callsign-cli-${version}\\.tgz`));
    assert.match(out, new RegExp(`pip install ${base}/${wheelFilename(version)}`));
    assert.match(out, new RegExp(`go get github\\.com/${fork}/runtimes/go/callsign@${tag}`));
    assert.match(out, new RegExp(`gh attestation verify <file> --repo ${fork}`));
  });
});

describe("bundled CLI release helpers", () => {
  it("strips runtime dependencies and appends extra files without mutating the input manifest", () => {
    const pkg = {
      name: "@callsign/cli",
      version: "1.0.0",
      files: ["dist"],
      dependencies: { commander: "^15.1.0", zod: "^4.6.7" },
    };
    const stripped = stripRuntimeDependencies(pkg, ["THIRD-PARTY-LICENSES.txt", "dist"]);
    assert.equal("dependencies" in stripped, false);
    assert.deepEqual(stripped.files, ["dist", "THIRD-PARTY-LICENSES.txt"]);
    assert.deepEqual(pkg.dependencies, { commander: "^15.1.0", zod: "^4.6.7" });
  });

  it("collects deterministic third-party license notices across direct and transitive dependencies", () => {
    const dir = mkdtempSync(join(tmpdir(), "callsign-licenses-"));
    try {
      const aDir = join(dir, "a");
      const bDir = join(dir, "b");
      mkdirSync(aDir, { recursive: true });
      mkdirSync(bDir, { recursive: true });
      writeFileSync(join(aDir, "package.json"), JSON.stringify({ name: "a", version: "1.0.0", license: "MIT" }));
      writeFileSync(join(aDir, "LICENSE-MIT"), "MIT License A\r\n");
      writeFileSync(
        join(bDir, "package.json"),
        JSON.stringify({ name: "@scope/b", version: "2.0.0", license: "Apache-2.0" }),
      );
      writeFileSync(join(bDir, "LICENSE"), "Apache License B\n");
      const deps = {
        a: { version: "1.0.0", path: aDir, dependencies: { "@scope/b": { version: "2.0.0", path: bDir } } },
        "@scope/b": { version: "2.0.0", path: bDir },
      };
      const out1 = collectThirdPartyLicenses(deps);
      const out2 = collectThirdPartyLicenses(deps);
      assert.equal(out1, out2);
      assert.equal(out1.includes("\r"), false);
      assert.match(out1, /- @scope\/b@2\.0\.0\n- a@1\.0\.0/);
      assert.match(out1, /@scope\/b@2\.0\.0 \(Apache-2\.0\)/);
      assert.match(out1, /Apache License B/);
      assert.match(out1, /a@1\.0\.0 \(MIT\)/);
      assert.match(out1, /MIT License A/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("python wheel", () => {
  it("builds a deterministic PEP 427 wheel matching the package version and valid RECORD hashes", () => {
    const repoRoot = resolve(import.meta.dirname, "../..");
    const version = JSON.parse(
      readFileSync(new URL("../../packages/cli/package.json", import.meta.url), "utf8"),
    ).version;
    assert.equal(readPythonVersion(repoRoot), version);
    assert.equal(wheelFilename(version), `callsign_runtime-${version}-py3-none-any.whl`);
    const a = buildPythonWheel(repoRoot, version);
    const b = buildPythonWheel(repoRoot, version);
    assert.equal(Buffer.compare(a, b), 0, "wheel output must be byte-for-byte deterministic");

    const entries = new Map();
    let pos = 0;
    while (pos + 30 <= a.length && a.readUInt32LE(pos) === 0x04034b50) {
      const method = a.readUInt16LE(pos + 8);
      const compSize = a.readUInt32LE(pos + 18);
      const nameLen = a.readUInt16LE(pos + 26);
      const extraLen = a.readUInt16LE(pos + 28);
      const name = a.subarray(pos + 30, pos + 30 + nameLen).toString("utf8");
      const raw = a.subarray(pos + 30 + nameLen + extraLen, pos + 30 + nameLen + extraLen + compSize);
      entries.set(name, method === 8 ? inflateRawSync(raw) : raw);
      pos += 30 + nameLen + extraLen + compSize;
    }
    const distInfo = `callsign_runtime-${version}.dist-info`;
    assert.ok(entries.has("callsign/__init__.py"));
    assert.ok(entries.has("callsign/py.typed"));
    assert.match(entries.get(`${distInfo}/METADATA`).toString("utf8"), new RegExp(`^Version: ${version}$`, "m"));
    assert.match(entries.get(`${distInfo}/WHEEL`).toString("utf8"), /^Tag: py3-none-any$/m);
    const record = entries.get(`${distInfo}/RECORD`).toString("utf8").trim().split("\n");
    for (const line of record) {
      const [file, hashField, sizeField] = line.split(",");
      if (file === `${distInfo}/RECORD`) continue;
      const data = entries.get(file);
      assert.ok(data, `RECORD references missing ${file}`);
      assert.equal(Number(sizeField), data.length);
      assert.equal(hashField, `sha256=${createHash("sha256").update(data).digest("base64url")}`);
    }
  });
});

function buildTestTgz(files) {
  const chunks = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, 100, "utf8");
    header.write("0000644\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    chunks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(chunks));
}

describe("tarball source maps", () => {
  it("accepts a tarball whose .js.map embeds non-empty sourcesContent", () => {
    const tgz = buildTestTgz({
      "package/dist/index.js": "export const x = 1;\n//# sourceMappingURL=index.js.map\n",
      "package/dist/index.js.map": JSON.stringify({
        version: 3,
        file: "index.js",
        sources: ["../src/index.ts"],
        sourcesContent: ["export const x: number = 1;\n"],
        mappings: "AAAA",
      }),
    });
    assert.doesNotThrow(() => validateTarballSourceMapsBuffer(tgz, "inline.tgz"));
  });

  it("accepts a tarball whose .js.map resolves to an archived source file", () => {
    const tgz = buildTestTgz({
      "package/src/index.ts": "export const x: number = 1;\n",
      "package/dist/index.js": "export const x = 1;\n//# sourceMappingURL=index.js.map\n",
      "package/dist/index.js.map": JSON.stringify({
        version: 3,
        file: "index.js",
        sources: ["../src/index.ts"],
        mappings: "AAAA",
      }),
    });
    assert.doesNotThrow(() => validateTarballSourceMapsBuffer(tgz, "archived.tgz"));
  });

  it("rejects a tarball with dangling relative sources and missing or empty sourcesContent", () => {
    const missingContent = buildTestTgz({
      "package/dist/index.js": "export const x = 1;\n",
      "package/dist/index.js.map": JSON.stringify({
        version: 3,
        file: "index.js",
        sources: ["../../src/index.ts"],
        mappings: "AAAA",
      }),
    });
    assert.throws(
      () => validateTarballSourceMapsBuffer(missingContent, "dangling.tgz"),
      /Dangling source maps in dangling\.tgz.*package\/dist\/index\.js\.map.*\.\.\/\.\.\/src\/index\.ts/s,
    );

    const emptyContent = buildTestTgz({
      "package/dist/index.js.map": JSON.stringify({
        version: 3,
        file: "index.js",
        sources: ["../src/index.ts"],
        sourcesContent: [""],
        mappings: "AAAA",
      }),
    });
    assert.throws(
      () => validateTarballSourceMapsBuffer(emptyContent, "empty.tgz"),
      /Dangling source maps in empty\.tgz.*package\/dist\/index\.js\.map/s,
    );
  });

  it("validates a .tgz file on disk via validateTarballSourceMaps", () => {
    const dir = mkdtempSync(join(tmpdir(), "callsign-smap-"));
    try {
      const okPath = join(dir, "ok.tgz");
      writeFileSync(
        okPath,
        buildTestTgz({
          "package/dist/a.js.map": JSON.stringify({
            version: 3,
            sources: ["../src/a.ts"],
            sourcesContent: ["export const a = 1;\n"],
            mappings: "",
          }),
        }),
      );
      assert.doesNotThrow(() => validateTarballSourceMaps(okPath));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
