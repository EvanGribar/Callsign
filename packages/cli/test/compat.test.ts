/**
 * Backwards compatibility against every recorded release (compat/releases/<version>/, written by
 * scripts/compat-capture.mjs from that release's own tarballs).
 *
 * For each past release this checks that the current build:
 *   1. reads the project that release left behind (config, registry, manifest) and keeps every
 *      identifier it had, with its status: nothing retired, nothing renumbered;
 *   2. still prints every key of every `--json` result, with no type it did not print before;
 *   3. still exports everything the release's runtime exported, in ESM and CommonJS.
 *
 * A failure here means a change breaks something docs/compatibility.md promises. Either undo it,
 * or make it a deliberate breaking change in the next major version.
 */
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without types
import {
  compareRuntime,
  compareShapes,
  listReleases,
  pickCode,
  releasesDir,
  runCli,
  runScenario,
  runtimeSurface,
  tempDir,
} from "../../../scripts/compat-lib.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BIN = join(ROOT, "packages/cli/dist/bin.js");
const RUNTIME = join(ROOT, "packages/runtime");
const readJson = (p: string): any => JSON.parse(readFileSync(p, "utf8"));

const releases: string[] = listReleases(ROOT);
const scratch: string[] = [];
const fresh = (label: string): string => {
  const d: string = tempDir(label);
  scratch.push(d);
  return d;
};
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

describe("recorded releases", () => {
  it("has records to test against", () => {
    expect(releases.length).toBeGreaterThanOrEqual(4);
    for (const v of ["0.1.0", "0.2.0", "0.3.1", "0.4.0"]) expect(releases).toContain(v);
  });

  // One run of the standard scenario with the current CLI is shared by every release below.
  let current: Record<string, Record<string, string[]>> | undefined;
  const currentShapes = () => (current ??= runScenario(BIN, join(fresh("scenario"), "project")));

  for (const version of releases) {
    describe(`v${version}`, () => {
      const dir = join(releasesDir(ROOT), version);

      it("current CLI keeps every identifier from that release's project", () => {
        const work = join(fresh("project"), "p");
        cpSync(join(dir, "project"), work, { recursive: true });
        const before = readJson(join(work, ".callsign/errors.json"));
        expect(Object.keys(before.errors).length).toBeGreaterThan(0);

        // Reading it: the old registry is valid for the current CLI.
        const listed = runCli(BIN, work, ["list", "--json"]);
        expect(listed.code, listed.err).toBe(0);

        // Reconciling it: old codes are untouched, whatever newer detection adds.
        const gen = runCli(BIN, work, ["generate", "--json"]);
        expect(gen.code, gen.out + gen.err).toBe(0);
        const after = readJson(join(work, ".callsign/errors.json"));
        for (const [code, entry] of Object.entries<any>(before.errors)) {
          expect(after.errors[code], code).toBeDefined();
          expect(after.errors[code].status, code).toBe(entry.status);
          expect(after.errors[code].file, code).toBe(entry.file);
        }
        expect(runCli(BIN, work, ["check", "--json"]).json.ok).toBe(true);

        // Its release manifest still works with `diff` and `inspect`, and nothing was retired.
        const diff = runCli(BIN, work, ["diff", "callsign-manifest-1.0.0.json", "current", "--json"]);
        expect(diff.code, diff.out + diff.err).toBe(0);
        expect(diff.json.summary.retired).toBe(0);
        const code = pickCode(before);
        const inspected = runCli(BIN, work, ["inspect", code, "--manifest", "callsign-manifest-1.0.0.json", "--json"]);
        expect(inspected.code, inspected.out + inspected.err).toBe(0);
      });

      it("current CLI still prints every field that release printed", () => {
        const then = readJson(join(dir, "shapes.json"));
        const problems: string[] = [];
        for (const [command, shape] of Object.entries<any>(then)) {
          const now = currentShapes()[command];
          if (!now) problems.push(`${command}: no longer produces JSON`);
          else problems.push(...compareShapes(command, shape, now));
        }
        expect(problems).toEqual([]);
      });

      it("current runtime still exports everything that release did", async () => {
        const then = readJson(join(dir, "runtime.json"));
        expect(existsSync(join(RUNTIME, "dist"))).toBe(true);
        expect(compareRuntime(then, await runtimeSurface(RUNTIME))).toEqual([]);
      });
    });
  }
});
