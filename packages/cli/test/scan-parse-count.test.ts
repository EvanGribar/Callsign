import * as babel from "@babel/parser";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { fixture } from "./helpers.js";

it("parses each JS/TS file exactly once across >512 files, cross-file imports, wrappers, and freshBranches", async () => {
  const fx = fixture({
    "src/a-errors.ts": [
      "export class DomainError extends Error {}",
      'export function normalize(err: unknown) { if (err instanceof Error) return err; return new DomainError("fresh"); }',
      "export function tag(err: Error) { (err as { tagged?: boolean }).tagged = true; return err; }",
    ].join("\n"),
  });
  let parseCount = 0;
  try {
    const fillerCount = 520;
    for (let i = 0; i < fillerCount; i++) {
      fx.write(`src/m${String(i).padStart(3, "0")}.ts`, `export const v${i} = ${i};`);
    }
    fx.write(
      "src/z-caller.ts",
      [
        'import { DomainError, normalize, tag } from "./a-errors";',
        "export function run(e: unknown) {",
        '  if (!e) throw new DomainError("missing");',
        '  if (e === "tag") throw tag(new DomainError("tagged"));',
        "  throw normalize(e);",
        "}",
      ].join("\n"),
    );

    const totalJsFiles = fillerCount + 2; // a-errors.ts + 520 fillers + z-caller.ts

    vi.resetModules();
    vi.doMock("@babel/parser", () => ({
      ...babel,
      parse: (...args: Parameters<typeof babel.parse>) => {
        parseCount++;
        return babel.parse(...args);
      },
    }));

    const { scanProject } = await import("../src/scan.js");
    const loaded = loadConfig(fx.root);
    const scan = await scanProject(loaded, { includeSource: false });

    expect(scan.problems).toEqual([]);
    expect(parseCount).toBe(totalJsFiles);

    // Cross-file class import, cross-file passesThrough wrapper, and freshBranches normalizer all resolved.
    expect(scan.sites.map((s) => [s.file, s.kind, s.message])).toEqual([
      ["src/a-errors.ts", "DomainError", "fresh"],
      ["src/z-caller.ts", "DomainError", "missing"],
      ["src/z-caller.ts", "DomainError", "tagged"],
    ]);
    expect(scan.ambiguous).toHaveLength(1);
    expect(scan.ambiguous[0]!.file).toBe("src/z-caller.ts");

    // Read-only scan drops raw source text while preserving isNameFree.
    const caller = scan.files.find((f) => f.file === "src/z-caller.ts")!;
    expect(caller.source).toBe("");
    expect(caller.isNameFree("DomainError")).toBe(false);
    expect(caller.isNameFree("identify")).toBe(true);
  } finally {
    vi.doUnmock("@babel/parser");
    vi.resetModules();
    fx.cleanup();
  }
}, 30000);
