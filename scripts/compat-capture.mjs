#!/usr/bin/env node
// Records what one Callsign release does, for the compatibility tests (see compat-lib.mjs).
//
// Usage: node scripts/compat-capture.mjs --version <v> --bin <cli bin.js> --runtime <runtime package dir>
//   For a release already shipped, install its tarballs somewhere and point at them:
//     node scripts/compat-capture.mjs --version 0.3.1 --bin /tmp/x/node_modules/@callsign-dev/cli/dist/bin.js \
//          --runtime /tmp/x/node_modules/@callsign-dev/runtime
//   The release workflow runs it on the new release with the freshly built packages.
// The recording is written to compat/releases/<version>/ and never edited afterwards.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { releasesDir, runCli, runScenario, runtimeSurface, tempDir } from "./compat-lib.mjs";

const root = resolve(import.meta.dirname, "..");
const { values: a } = parseArgs({ options: { version: { type: "string" }, bin: { type: "string" }, runtime: { type: "string" } } });
if (!a.version || !a.bin || !a.runtime) throw new Error("usage: compat-capture.mjs --version <v> --bin <bin.js> --runtime <dir>");
const bin = resolve(a.bin);
const reported = runCli(bin, process.cwd(), ["--version"]).out.trim();
if (reported !== a.version) console.warn(`note: the CLI says it is ${reported}, recording as ${a.version}`);

const work = tempDir("capture");
try {
  const project = join(work, "project");
  const projectV2 = join(work, "project-v2");
  const shapes = runScenario(bin, project, { v2Dir: projectV2 });
  const out = join(releasesDir(root), a.version);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  for (const junk of ["node_modules"]) {
    rmSync(join(project, junk), { recursive: true, force: true });
    rmSync(join(projectV2, junk), { recursive: true, force: true });
  }
  cpSync(project, join(out, "project"), { recursive: true });
  const v2RegPath = join(projectV2, ".callsign/errors.json");
  if (existsSync(v2RegPath) && JSON.parse(readFileSync(v2RegPath, "utf8")).schemaVersion === 2) {
    cpSync(projectV2, join(out, "project-v2"), { recursive: true });
  }
  writeFileSync(join(out, "shapes.json"), JSON.stringify(shapes, null, 2) + "\n");
  writeFileSync(join(out, "runtime.json"), JSON.stringify(await runtimeSurface(resolve(a.runtime)), null, 2) + "\n");
  console.log(`recorded ${a.version}: ${Object.keys(shapes).length} command shapes`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
