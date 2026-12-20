// CycloneDX 1.5 software bill of materials for one Callsign package, built from the real
// production dependency tree (`pnpm ls --prod`) and the hashes pinned in pnpm-lock.yaml.
// No third-party tooling and no timestamp or random serial, so the same inputs give the same file.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** `name@version` -> hex SHA-512, from the lockfile's `resolution: {integrity: sha512-...}` lines. */
export function lockfileHashes(lockText) {
  const hashes = new Map();
  const re = /^ {2}'?((?:@[^/@\s']+\/)?[^@\s']+@[^:\s'(]+)'?:\r?\n {4}resolution: \{integrity: sha512-([A-Za-z0-9+/=]+)/gm;
  for (const m of lockText.matchAll(re)) hashes.set(m[1], Buffer.from(m[2], "base64").toString("hex"));
  return hashes;
}

export const purl = (name, version) => `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;
export const pypiPurl = (name, version) => `pkg:pypi/${name.toLowerCase().replace(/_/g, "-")}@${version}`;

const NON_SPDX_IDS = new Set([
  "UNLICENSED",
  "NONE",
  "NOASSERTION",
  "PROPRIETARY",
  "CUSTOM",
  "PRIVATE",
  "COMMERCIAL",
  "UNKNOWN",
]);
const SPDX_OPERATORS = new Set(["AND", "OR", "WITH"]);
const SPDX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*\+?$/;
const SPDX_EXCEPTION_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const SPDX_REF_RE = /^(?:DocumentRef-[A-Za-z0-9.-]+:)?LicenseRef-[A-Za-z0-9.-]+$/;

function isSingleSpdxId(token) {
  if (!SPDX_ID_RE.test(token)) return false;
  if (SPDX_OPERATORS.has(token)) return false;
  if (SPDX_REF_RE.test(token)) return false;
  if (NON_SPDX_IDS.has(token.toUpperCase())) return false;
  return true;
}

function isCompoundSpdxExpression(text) {
  const tokens = text.match(/\(|\)|[^\s()]+/g);
  if (!tokens || tokens.length < 2) return false;
  let pos = 0;
  let hasCompound = false;

  const parseSimple = () => {
    if (pos >= tokens.length) return false;
    const tok = tokens[pos++];
    if (!isSingleSpdxId(tok) && !SPDX_REF_RE.test(tok)) return false;
    if (tokens[pos] === "WITH") {
      hasCompound = true;
      pos++;
      if (pos >= tokens.length) return false;
      const exc = tokens[pos++];
      if (!SPDX_EXCEPTION_RE.test(exc) || SPDX_OPERATORS.has(exc)) return false;
    }
    return true;
  };

  const parseTerm = () => {
    if (tokens[pos] === "(") {
      hasCompound = true;
      pos++;
      if (!parseExpr()) return false;
      if (tokens[pos] !== ")") return false;
      pos++;
      return true;
    }
    return parseSimple();
  };

  const parseExpr = () => {
    if (!parseTerm()) return false;
    while (tokens[pos] === "AND" || tokens[pos] === "OR") {
      hasCompound = true;
      pos++;
      if (!parseTerm()) return false;
    }
    return true;
  };

  return parseExpr() && pos === tokens.length && hasCompound;
}

/**
 * Classify a license string for CycloneDX 1.5:
 * - single SPDX identifier -> `{ license: { id } }`
 * - compound SPDX expression -> `{ expression }`
 * - non-SPDX text -> `{ license: { name } }`
 */
export function formatLicense(raw) {
  if (typeof raw !== "string") return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  if (isSingleSpdxId(text)) return { license: { id: text } };
  if (isCompoundSpdxExpression(text)) return { expression: text };
  return { license: { name: text } };
}

/**
 * @param {{name: string, version: string, description?: string, license?: string}} pkg the package being released
 * @param {Array<{name: string, version: string, path?: string, dependencies?: object}>} deps the `pnpm ls --json` dependency map of that package, as an array of nodes
 * @param {Map<string,string>} hashes from lockfileHashes
 * @param {string} tarballSha256 SHA-256 of the packed tarball
 * @param {(path: string) => string | undefined} [licenseOf] reads a dependency's license from its folder
 */
export function buildSbom(pkg, deps, hashes, tarballSha256, licenseOf = () => undefined) {
  const rootRef = purl(pkg.name, pkg.version);
  const components = new Map(); // ref -> component
  const edges = new Map(); // ref -> Set(ref)
  const walk = (parentRef, map) => {
    for (const [name, node] of Object.entries(map ?? {})) {
      const ref = purl(name, node.version);
      if (!edges.has(parentRef)) edges.set(parentRef, new Set());
      edges.get(parentRef).add(ref);
      if (!components.has(ref)) {
        const hash = hashes.get(`${name}@${node.version}`);
        const license = formatLicense(node.path ? licenseOf(node.path) : undefined);
        components.set(ref, {
          type: "library",
          "bom-ref": ref,
          name,
          version: node.version,
          purl: ref,
          ...(hash ? { hashes: [{ alg: "SHA-512", content: hash }] } : {}),
          ...(license ? { licenses: [license] } : {}),
        });
      }
      walk(ref, node.dependencies);
    }
  };
  walk(rootRef, deps);
  const sorted = [...components.values()].sort((a, b) => a["bom-ref"].localeCompare(b["bom-ref"]));
  const dependencies = [rootRef, ...sorted.map((c) => c["bom-ref"])].map((ref) => ({
    ref,
    dependsOn: [...(edges.get(ref) ?? [])].sort(),
  }));
  const rootLicense = formatLicense(pkg.license);
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: {
        type: "library",
        "bom-ref": rootRef,
        name: pkg.name,
        version: pkg.version,
        purl: rootRef,
        ...(pkg.description ? { description: pkg.description } : {}),
        ...(rootLicense ? { licenses: [rootLicense] } : {}),
        hashes: [{ alg: "SHA-256", content: tarballSha256 }],
      },
    },
    components: sorted,
    dependencies,
  };
}

/** The production dependency tree of the package in `pkgDir`, as `pnpm ls --json` reports it. */
export function productionTree(pkgDir) {
  const tree = JSON.parse(
    execFileSync("pnpm", ["ls", "--prod", "--json", "--depth=Infinity"], {
      cwd: pkgDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      shell: process.platform === "win32",
    }),
  );
  return tree[0]?.dependencies ?? {};
}

/** SBOM for the package in `pkgDir` (production dependencies only; devDependencies never ship). */
export function sbomForPackage(repoRoot, pkgDir, tarballPath) {
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
  const deps = productionTree(pkgDir);
  const hashes = lockfileHashes(readFileSync(join(repoRoot, "pnpm-lock.yaml"), "utf8"));
  const licenseOf = (path) => {
    try {
      const l = JSON.parse(readFileSync(join(path, "package.json"), "utf8")).license;
      return typeof l === "string" ? l : undefined;
    } catch {
      return undefined;
    }
  };
  const tarballSha = createHash("sha256").update(readFileSync(tarballPath)).digest("hex");
  return buildSbom(pkg, deps, hashes, tarballSha, licenseOf);
}

function readPythonProjectMetadata(repoRoot) {
  const pyproject = readFileSync(join(repoRoot, "runtimes/python/pyproject.toml"), "utf8").replace(/\r\n/g, "\n");
  const start = pyproject.search(/^\[project\]\s*$/m);
  if (start === -1) throw new Error("runtimes/python/pyproject.toml has no [project] table");
  const after = pyproject.slice(start + "[project]".length);
  const nextSection = after.search(/^\[/m);
  const section = nextSection === -1 ? after : after.slice(0, nextSection);

  const name = /^name\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  const version = /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  if (!name) throw new Error("runtimes/python/pyproject.toml [project] has no name");
  if (!version) throw new Error("runtimes/python/pyproject.toml [project] has no version");
  const description = /^description\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  const license =
    /^license\s*=\s*"([^"]+)"/m.exec(section)?.[1] ??
    /^license\s*=\s*\{[^}]*\btext\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  return { name, version, description, license };
}

/** Deterministic CycloneDX 1.5 SBOM for the pure-Python `callsign-runtime` wheel (zero dependencies). */
export function sbomForPythonWheel(repoRoot, wheelPath) {
  const pkg = readPythonProjectMetadata(repoRoot);
  const rootRef = pypiPurl(pkg.name, pkg.version);
  const wheelSha = createHash("sha256").update(readFileSync(wheelPath)).digest("hex");
  const rootLicense = formatLicense(pkg.license);
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      component: {
        type: "library",
        "bom-ref": rootRef,
        name: pkg.name,
        version: pkg.version,
        purl: rootRef,
        ...(pkg.description ? { description: pkg.description } : {}),
        ...(rootLicense ? { licenses: [rootLicense] } : {}),
        hashes: [{ alg: "SHA-256", content: wheelSha }],
      },
    },
    components: [],
    dependencies: [{ ref: rootRef, dependsOn: [] }],
  };
}
