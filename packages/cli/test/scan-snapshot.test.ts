import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { exposureReport } from "../src/exposure.js";
import { scanProject } from "../src/scan.js";
import { fixture } from "./helpers.js";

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
