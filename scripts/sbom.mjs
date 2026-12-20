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
  const re =
    /^ {2}'?((?:@[^/@\s']+\/)?[^@\s']+@[^:\s'(]+)'?:\r?\n {4}resolution: \{integrity: sha512-([A-Za-z0-9+/=]+)/gm;
  for (const m of lockText.matchAll(re)) hashes.set(m[1], Buffer.from(m[2], "base64").toString("hex"));
  return hashes;
}

export const purl = (name, version) => `pkg:npm/${name.replace(/^@/, "%40")}@${version}`;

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
        const license = node.path ? licenseOf(node.path) : undefined;
        components.set(ref, {
          type: "library",
          "bom-ref": ref,
          name,
          version: node.version,
          purl: ref,
          ...(hash ? { hashes: [{ alg: "SHA-512", content: hash }] } : {}),
          ...(license ? { licenses: [{ license: { id: license } }] } : {}),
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
        ...(pkg.license ? { licenses: [{ license: { id: pkg.license } }] } : {}),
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
