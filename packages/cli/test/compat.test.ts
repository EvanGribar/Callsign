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
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without types
import { readSurface } from "../../../scripts/cli-surface.mjs";
// @ts-expect-error plain ES module without types
import { compareRuntime, compareShapes, listReleases, pickCode, releasesDir, runCli, runScenario, runtimeSurface, tempDir } from "../../../scripts/compat-lib.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const BIN = join(ROOT, "packages/cli/dist/bin.js");
const RUNTIME = join(ROOT, "packages/runtime");
const readJson = (p: string): any => JSON.parse(readFileSync(p, "utf8"));

const lf = (text: string): string => text.replaceAll("\r\n", "\n");

const releases: string[] = listReleases(ROOT);
const scratch: string[] = [];
const fresh = (label: string): string => {
  const d: string = tempDir(label);
  scratch.push(d);
  return d;
};
afterAll(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

describe("recorded releases", () => {
  it("has records to test against", () => {
    // Every published release. v0.3.0 is missing because it never had tarballs; v0.3.1 replaced it.
    const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
    const published = [...changelog.matchAll(/^## \[?(\d+\.\d+\.\d+)\]?/gm)].map((m) => m[1]!).filter((v) => v !== "0.3.0");
    expect(published).toContain("0.1.0");
    // The release pull request adds its own changelog entry before its record is captured.
    const version = readJson(join(ROOT, "package.json")).version;
    for (const v of published) if (v !== version) expect(releases, v).toContain(v);
  });

  // One run of the standard scenario with the current CLI is shared by every release below.
  let current: Record<string, Record<string, string[]>> | undefined;
  const currentShapes = () => (current ??= runScenario(BIN, join(fresh("scenario"), "project")));

  it(
    "current CLI covers every command that accepts --json",
    () => {
      const surface: { commands: Record<string, string[]> } = readSurface(BIN);
      const jsonCommands = Object.entries(surface.commands)
        .filter(([, flags]) => flags.includes("--json"))
        .map(([name]) => name);
      expect(jsonCommands.length).toBeGreaterThanOrEqual(15);

      const shapes = currentShapes();
      const missing = jsonCommands.filter((cmd) => {
        const matchingKeys = Object.keys(shapes).filter((k) => k.split(":")[0].split(".")[0] === cmd);
        return matchingKeys.length === 0 || matchingKeys.every((k) => Object.keys(shapes[k] ?? {}).length === 0);
      });
      expect(
        missing,
        `Commands accepting --json without a recorded non-empty shape in runScenario: ${missing.join(", ")}`,
      ).toEqual([]);
    },
    60_000,
  );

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
        // An error-only registry never moves to version 2, and nothing about it is rewritten: without
        // the codes newer detection added, it is the file that release wrote, byte for byte.
        expect(before.schemaVersion).toBe(1);
        expect(after.schemaVersion).toBe(1);
        const written = readFileSync(join(work, ".callsign/errors.json"), "utf8");
        expect(written).toBe(`${JSON.stringify(after, null, 2)}\n`);
        const kept = { ...after, errors: Object.fromEntries(Object.entries(after.errors).filter(([code]) => code in before.errors)) };
        expect(`${JSON.stringify(kept, null, 2)}\n`).toBe(lf(readFileSync(join(dir, "project/.callsign/errors.json"), "utf8")));
        expect(runCli(BIN, work, ["check", "--json"]).json.ok).toBe(true);

        // Its release manifest still works with `diff` and `inspect`, and nothing was retired.
        const diff = runCli(BIN, work, ["diff", "callsign-manifest-1.0.0.json", "current", "--json"]);
        expect(diff.code, diff.out + diff.err).toBe(0);
        expect(diff.json.summary.retired).toBe(0);
        const code = pickCode(before);
        const inspected = runCli(BIN, work, ["inspect", code, "--manifest", "callsign-manifest-1.0.0.json", "--json"]);
        expect(inspected.code, inspected.out + inspected.err).toBe(0);
      });

      const v2Source = join(dir, "project-v2");
      if (existsSync(v2Source)) {
        it("current CLI keeps every throw and failure code from that release's v2 project", () => {
          const work = join(fresh("project-v2"), "p");
          cpSync(v2Source, work, { recursive: true });
          const before = readJson(join(work, ".callsign/errors.json"));
          expect(before.schemaVersion).toBe(2);
          const beforeEntries = Object.entries<any>(before.errors);
          expect(beforeEntries.some(([, e]) => e.type === "failure-site" && e.status === "active")).toBe(true);
          expect(beforeEntries.some(([, e]) => e.type !== "failure-site" && e.status === "active")).toBe(true);

          const listed = runCli(BIN, work, ["list", "--json"]);
          expect(listed.code, listed.err).toBe(0);

          const gen = runCli(BIN, work, ["generate", "--json"]);
          expect(gen.code, gen.out + gen.err).toBe(0);
          const after = readJson(join(work, ".callsign/errors.json"));
          expect(after.schemaVersion).toBe(2);
          for (const [code, entry] of beforeEntries) {
            expect(after.errors[code], code).toBeDefined();
            expect(after.errors[code].status, code).toBe(entry.status);
            expect(after.errors[code].file, code).toBe(entry.file);
            expect(after.errors[code].type, code).toBe(entry.type);
          }

          const checked = runCli(BIN, work, ["check", "--json"]);
          expect(checked.code, checked.out + checked.err).toBe(0);
          expect(checked.json.ok).toBe(true);

          const diff = runCli(BIN, work, ["diff", "callsign-manifest-1.0.0.json", "current", "--json"]);
          expect(diff.code, diff.out + diff.err).toBe(0);
          expect(diff.json.summary.retired).toBe(0);

          const throwCode = pickCode(before);
          const failureCode = beforeEntries.find(([, e]) => e.type === "failure-site" && e.status === "active")![0];
          for (const code of [throwCode, failureCode]) {
            const inspected = runCli(BIN, work, ["inspect", code, "--manifest", "callsign-manifest-1.0.0.json", "--json"]);
            expect(inspected.code, inspected.out + inspected.err).toBe(0);
          }

          const exposure = runCli(BIN, work, ["exposure", "--json"]);
          expect(exposure.code, exposure.out + exposure.err).toBe(0);
          expect(exposure.json.ok).toBe(true);
          expect(exposure.json.summary.failureAnnotations).toBeGreaterThan(0);

          // Version 2 is kept for good: removing every failure mark retires the codes, not the format.
          for (const file of new Set(beforeEntries.filter(([, e]) => e.type === "failure-site").map(([, e]) => e.file as string))) {
            const path = join(work, file);
            writeFileSync(path, readFileSync(path, "utf8").replace(/^.*callsign:failure.*\r?\n/gm, ""));
          }
          const removed = runCli(BIN, work, ["generate", "--json"]);
          expect(removed.code, removed.out + removed.err).toBe(0);
          const last = readJson(join(work, ".callsign/errors.json"));
          expect(last.schemaVersion).toBe(2);
          for (const [code, entry] of beforeEntries) expect(last.errors[code].status, code).toBe(entry.type === "failure-site" ? "retired" : entry.status);
        });
      }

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
