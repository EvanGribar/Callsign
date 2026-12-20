// An npm-shrinkwrap.json for @callsign/cli, generated from the dependency tree this repository
// tests (pnpm-lock.yaml: exact versions and SHA-512 integrity hashes). npm honours the
// shrinkwrap of a package it installs, so `npm install callsign-cli-X.Y.Z.tgz` installs exactly
// these dependency versions and rejects any file whose hash differs, instead of resolving
// version ranges from the registry at install time. Packages without dependencies get none.
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** `name@version` -> "sha512-<base64>", from the lockfile's `resolution: {integrity: ...}` lines. */
export function lockfileIntegrity(lockText) {
  const map = new Map();
  const re =
    /^ {2}'?((?:@[^/@\s']+\/)?[^@\s']+@[^:\s'(]+)'?:\r?\n {4}resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)/gm;
  for (const m of lockText.matchAll(re)) map.set(m[1], m[2]);
  return map;
}

/**
 * @param {{name: string, version: string, dependencies?: object, engines?: object}} pkg
 * @param {Record<string, {version: string, resolved?: string, dependencies?: object}>} deps `pnpm ls --prod --json` dependencies
 * @param {Map<string,string>} integrity from lockfileIntegrity
 * @param {(path: string) => object | undefined} [manifestOf] reads a dependency's package.json from its folder
 * @returns the shrinkwrap object, or null when the package has no dependencies
 */
export function buildShrinkwrap(pkg, deps, integrity, manifestOf = () => undefined) {
  if (Object.keys(deps).length === 0) return null;
  const packages = {};
  const place = (parentDir, name, node) => {
    // Hoist to the top level unless another version already sits there.
    const top = `node_modules/${name}`;
    const existing = packages[top];
    const dir = !existing || existing.version === node.version ? top : `${parentDir}/node_modules/${name}`;
    if (packages[dir]) return dir; // same version already placed here
    const hash = integrity.get(`${name}@${node.version}`);
    if (!hash) throw new Error(`pnpm-lock.yaml has no integrity hash for ${name}@${node.version}`);
    if (!node.resolved) throw new Error(`no registry URL for ${name}@${node.version}`);
    const manifest = (node.path && manifestOf(node.path)) || {};
    const children = node.dependencies ?? {};
    packages[dir] = {
      version: node.version,
      resolved: node.resolved,
      integrity: hash,
      ...(manifest.license ? { license: manifest.license } : {}),
      ...(Object.keys(children).length
        ? {
            dependencies: Object.fromEntries(
              Object.entries(children)
                .map(([n, c]) => [n, c.version])
                .sort(([a], [b]) => a.localeCompare(b)),
            ),
          }
        : {}),
      ...(manifest.engines ? { engines: manifest.engines } : {}),
    };
    for (const [childName, child] of Object.entries(children)) place(dir, childName, child);
    return dir;
  };
  for (const [name, node] of Object.entries(deps)) place("", name, node);
  const sortedPackages = Object.fromEntries(Object.entries(packages).sort(([a], [b]) => a.localeCompare(b)));
  return {
    name: pkg.name,
    version: pkg.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {
        name: pkg.name,
        version: pkg.version,
        license: pkg.license,
        dependencies: pkg.dependencies,
        engines: pkg.engines,
      },
      ...sortedPackages,
    },
  };
}

export function readManifest(path) {
  try {
    return JSON.parse(readFileSync(join(path, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}
