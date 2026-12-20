import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { exposureReport } from "../src/exposure.js";
import { scanFailures } from "../src/failures.js";
import { scanSummary } from "../src/project.js";
import { scanProject } from "../src/scan.js";
import { fixture } from "./helpers.js";

const cliVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }
).version;

it("resolves imports across the tree cache boundary without retaining stale sources", async () => {
  const fx = fixture({ "src/a.ts": "export class Fault extends Error {}" });
  try {
    for (let i = 0; i < 513; i++) fx.write("src/b" + i + ".ts", "export const id = 1;");
    fx.write("src/z.ts", 'import { Fault } from "./a"; throw new Fault("test");');
    const loaded = loadConfig(fx.root);
    const scan = await scanProject(loaded);
    expect(scan.problems).toEqual([]);
    expect(scan.sites.map((s) => s.file)).toEqual(["src/z.ts"]);
    expect(scan.files.at(-1)?.isNameFree("Fault")).toBe(false);
    fx.write("src/z.ts", "// callsign:failure\nfunction invalid( {");
    expect((await exposureReport(loaded, { scan })).problems).toEqual([]);
    const next = await scanProject(loaded);
    expect((await exposureReport(loaded, { scan: next })).problems).toHaveLength(1);
  } finally {
    fx.cleanup();
  }
}, 30000);

it("fuses failure analysis across the 512-file tree cache boundary with zero extra parses and byte-for-byte parity", async () => {
  const fx = fixture({
    "src/a000.ts": `export async function early() { try { await fetch("/a"); } catch { return null; } }\n`,
    "src/non-shipped.test.ts": `export async function t() { try { await fetch("/t"); } catch {} }\n`,
  });
  try {
    for (let i = 1; i <= 513; i++) {
      const name = `src/m${String(i).padStart(4, "0")}.ts`;
      fx.write(name, `export const v${i} = ${i};\n`);
    }
    fx.write(
      "src/z999.ts",
      `export async function late() { const r = await fetch("/z"); if (!r.ok) return null; return r.json(); }\n`,
    );

    const loaded = loadConfig(fx.root);
    const expectedSummary = await scanSummary(loaded);
    const expectedFailures = await scanFailures(loaded);
    const expectedJson = JSON.stringify(
      { schemaVersion: 1, cliVersion, command: "scan", ok: true, ...expectedSummary, failures: expectedFailures },
      null,
      2,
    );

    const babel = await import("@babel/parser");
    const fsPromises = await import("node:fs/promises");
    const counts = { parse: 0, readFile: 0 };
    vi.resetModules();
    vi.doMock("@babel/parser", () => ({
      ...babel,
      parse: (...a: Parameters<typeof babel.parse>) => {
        counts.parse++;
        return babel.parse(...a);
      },
    }));
    vi.doMock("node:fs/promises", () => ({
      ...fsPromises,
      readFile: (...a: Parameters<typeof fsPromises.readFile>) => {
        counts.readFile++;
        return fsPromises.readFile(...a);
      },
    }));
    try {
      const { run } = await import("../src/cli.js");
      const plainOut: string[] = [];
      expect(
        await run(["--cwd", fx.root, "scan", "--json"], { out: (l: string) => plainOut.push(l), err: () => {} }),
      ).toBe(0);
      const plainParses = counts.parse;
      const plainReads = counts.readFile;

      counts.parse = 0;
      counts.readFile = 0;
      const failOut: string[] = [];
      expect(
        await run(["--cwd", fx.root, "scan", "--failures", "--json"], {
          out: (l: string) => failOut.push(l),
          err: () => {},
        }),
      ).toBe(0);

      expect(failOut.join("\n")).toBe(expectedJson);
      expect(counts.readFile).toBe(plainReads);
      expect(counts.parse).toBe(plainParses);
    } finally {
      vi.doUnmock("@babel/parser");
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  } finally {
    fx.cleanup();
  }
}, 30000);
