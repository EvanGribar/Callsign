/**
 * The public names docs/compatibility.md promises for 1.x and that no release record covers
 * (compat/stable-surface.json, kept by scripts/stable-surface.mjs). A missing name is a breaking
 * change; a new one has to be recorded on purpose, because it becomes part of the promise.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ES module without types
import { readSurface } from "../../../scripts/cli-surface.mjs";
// @ts-expect-error plain ES module without types
import { compareSurface, currentSurface, RECORD } from "../../../scripts/stable-surface.mjs";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const recorded: Record<string, string[]> = JSON.parse(readFileSync(join(ROOT, RECORD), "utf8"));

describe("stable surface", () => {
  it("matches the record", async () => {
    expect(compareSurface(recorded, await currentSurface())).toEqual({ missing: [], added: [] });
  });

  it("finds names in every group, so a parser that stops matching can't pass", async () => {
    const current: Record<string, string[]> = await currentSurface();
    expect(Object.keys(current)).toEqual(Object.keys(recorded));
    for (const [group, names] of Object.entries(current)) expect(names.length, group).toBeGreaterThan(1);
    for (const [group, names] of Object.entries(current)) if (group.startsWith("runtime:")) expect(names.length, group).toBeGreaterThanOrEqual(9);
  });

  it("reports removals, changes and additions", () => {
    expect(compareSurface({ a: ["x", "f(a)"] }, { a: ["x", "f(a, b)"], b: ["y"] })).toEqual({ missing: ["a: f(a)"], added: ["a: f(a, b)", "b: y"] });
  });

  it("documents every command, option, configuration key and Action input", () => {
    const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
    const cli = read("docs/cli.md");
    const surface: { global: string[]; commands: Record<string, string[]> } = readSurface(join(ROOT, "packages/cli/dist/bin.js"));
    const undocumented = [...surface.global, ...Object.entries(surface.commands).flatMap(([name, flags]) => [`callsign ${name}`, ...flags])].filter((text) => !cli.includes(text));
    expect(undocumented).toEqual([]);
    const configuration = read("docs/configuration.md");
    for (const option of recorded.configOptions!) expect(configuration).toContain(option.split(/[.:]/)[0]);
    const action = read("docs/github-action.md");
    for (const input of recorded.actionInputs!) expect(action).toContain(`| \`${input.split(" ")[0]}\` |`);
  });

  it("documents exactly the error types the code can report", () => {
    const dir = join(ROOT, "packages/cli/src");
    const source = readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    const cli = readFileSync(join(dir, "cli.ts"), "utf8");
    const errorType = /function errorType[\s\S]*?\n}/.exec(cli)![0];
    const emitted = [
      ...errorType.matchAll(/return "([a-z-]+)"/g),
      ...source.matchAll(/new (?:ManifestFileError|DiffSourceError)\(\s*"([a-z-]+)"/g),
      ...source.matchAll(/\bfail\(\s*"([a-z-]+)"/g),
      ...cli.matchAll(/type: "([a-z-]+)",\s*message:/g),
    ].map((m) => m[1]!);
    expect([...new Set(emitted)].sort()).toEqual(recorded.errorTypes);
  });
});
