#!/usr/bin/env node
// Records what one Callsign release does, for the compatibility tests (see compat-lib.mjs).
//
// Usage: node scripts/compat-capture.mjs --version <v> --bin <cli bin.js> --runtime <runtime package dir>
//   For a release already shipped, install its tarballs somewhere and point at them:
//     node scripts/compat-capture.mjs --version 0.3.1 --bin /tmp/x/node_modules/@callsign/cli/dist/bin.js \
//          --runtime /tmp/x/node_modules/@callsign/runtime
//   The release workflow runs it on the new release with the freshly built packages.
// The recording is written to compat/releases/<version>/ and never edited afterwards.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { releasesDir, runCli, runScenario, runtimeSurface, tempDir } from "./compat-lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { values: a } = parseArgs({ options: { version: { type: "string" }, bin: { type: "string" }, runtime: { type: "string" } } });
if (!a.version || !a.bin || !a.runtime) throw new Error("usage: compat-capture.mjs --version <v> --bin <bin.js> --runtime <dir>");
const bin = resolve(a.bin);
const reported = runCli(bin, process.cwd(), ["--version"]).out.trim();
if (reported !== a.version) console.warn(`note: the CLI says it is ${reported}, recording as ${a.version}`);

const work = tempDir("capture");
try {
  const project = join(work, "project");
  const shapes = runScenario(bin, project);
  const out = join(releasesDir(root), a.version);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const junk of ["node_modules"]) rmSync(join(project, junk), { recursive: true, force: true });
  cpSync(project, join(out, "project"), { recursive: true });
  writeFileSync(join(out, "shapes.json"), JSON.stringify(shapes, null, 2) + "\n");
  writeFileSync(join(out, "runtime.json"), JSON.stringify(await runtimeSurface(resolve(a.runtime)), null, 2) + "\n");
  console.log(`recorded ${a.version}: ${Object.keys(shapes).length} command shapes`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
