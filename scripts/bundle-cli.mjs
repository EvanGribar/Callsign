// Release-time bundling for @callsign-dev/cli: inlines all pure-JS runtime dependencies into dist/
// using Rolldown so the published CLI tarball is self-contained and offline-capable across every
// JavaScript package manager, while preserving both ./dist/bin.js and ./dist/index.js + .d.ts.
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { rolldown } from "rolldown";

const LICENSE_FILE_RE = /^(?:licen[cs]e|notice|copying)(?:[.-].+)?$/i;

/** Copies all TypeScript declaration files (*.d.ts) from `srcDir` to `destDir`, preserving layout. */
function copyDeclarations(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const from = join(srcDir, entry.name);
    const to = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDeclarations(from, to);
    } else if (entry.isFile() && entry.name.endsWith(".d.ts")) {
      copyFileSync(from, to);
    }
  }
}

/**
 * Bundles `@callsign-dev/cli`'s compiled `dist/bin.js` and `dist/index.js` along with all runtime
 * dependencies into `outDir`, and copies `.d.ts` files so library types remain intact.
 *
 * Output chunks stay flat inside `outDir` so `new URL("../package.json", import.meta.url)` in
 * `cli.ts` continues to resolve the package manifest.
 */
export async function bundleCli(pkgDir, outDir) {
  const srcDist = join(pkgDir, "dist");
  mkdirSync(outDir, { recursive: true });
  const bundle = await rolldown({
    input: {
      bin: join(srcDist, "bin.js"),
      index: join(srcDist, "index.js"),
    },
    platform: "node",
    cwd: pkgDir,
  });
  try {
    await bundle.write({
      dir: outDir,
      format: "esm",
      entryFileNames: "[name].js",
      chunkFileNames: "[name]-[hash].js",
      sourcemap: false,
      minify: true,
    });
  } finally {
    await bundle.close();
  }
  copyDeclarations(srcDist, outDir);
}

/**
 * Returns a copy of `pkg` with runtime `dependencies` removed and any `extraFiles` appended to
 * `files` (deduplicated) for packing a self-contained CLI tarball.
 */
export function stripRuntimeDependencies(pkg, extraFiles = []) {
  const next = { ...pkg };
  delete next.dependencies;
  if (extraFiles.length > 0) {
    const existing = Array.isArray(next.files) ? next.files : [];
    next.files = [...new Set([...existing, ...extraFiles])];
  }
  return next;
}

/**
 * Builds a deterministic THIRD-PARTY-LICENSES.txt notice covering every package in the
 * production dependency tree (`pnpm ls --prod --json` dependencies map).
 */
export function collectThirdPartyLicenses(deps) {
  const packages = new Map();
  const walk = (map) => {
    for (const [name, node] of Object.entries(map ?? {})) {
      const key = `${name}@${node.version}`;
      if (!packages.has(key)) {
        packages.set(key, { name, version: node.version, path: node.path });
      }
      walk(node.dependencies);
    }
  };
  walk(deps);

  const sorted = [...packages.entries()].sort(([a], [b]) => a.localeCompare(b));
  const sections = [
    "@callsign-dev/cli bundles the following third-party packages:\n\n" +
      sorted.map(([key]) => `- ${key}`).join("\n"),
  ];

  for (const [key, info] of sorted) {
    let licenseId = "UNKNOWN";
    if (info.path) {
      try {
        const manifest = JSON.parse(readFileSync(join(info.path, "package.json"), "utf8"));
        if (typeof manifest.license === "string" && manifest.license.trim()) {
          licenseId = manifest.license.trim();
        }
      } catch {
        // Leave licenseId as UNKNOWN if package.json cannot be read.
      }
    }

    const texts = [];
    if (info.path) {
      let entries = [];
      try {
        entries = readdirSync(info.path, { withFileTypes: true })
          .filter((e) => e.isFile() && LICENSE_FILE_RE.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b));
      } catch {
        entries = [];
      }
      for (const file of entries) {
        const content = readFileSync(join(info.path, file), "utf8").replace(/\r\n/g, "\n").trim();
        if (content) texts.push(content);
      }
    }

    const header = `${"=".repeat(80)}\n${key} (${licenseId})\n${"=".repeat(80)}`;
    const body = texts.length > 0 ? texts.join("\n\n---\n\n") : `License: ${licenseId}`;
    sections.push(`${header}\n\n${body}`);
  }

  return sections.join("\n\n") + "\n";
}
