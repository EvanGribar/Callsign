import { afterEach, describe, expect, it } from "vitest";
import { locate } from "../src/annotate.js";
import { loadConfig } from "../src/config.js";
import { exposureReport, analyzeSource } from "../src/exposure.js";
import { scanFailureSource } from "../src/failures.js";
import { generate } from "../src/generate.js";
import { parseAst, scanProject, scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

const ACCESSOR_SRC = `
class Store {
  accessor count = 0;

  fail() {
    try {
      fetch("/api/count");
    } catch {
      // callsign:failure APP-11111111 Count fetch failed
      return "APP-11111111";
    }
    throw new Error("count failed");
  }
}
`;

const DEFER_SRC = `
import defer * as heavy from "./heavy";

export function load() {
  try {
    fetch("/api/heavy");
  } catch {
    // callsign:failure APP-22222222 Heavy load failed
    return "APP-22222222";
  }
  if (!heavy) throw new Error("heavy missing");
}
`;

const DECLARE_DEC_SRC = `
function prop(): PropertyDecorator {
  return () => {};
}

class Model {
  @prop()
  declare id: string;

  save() {
    try {
      fetch("/api/model");
    } catch {
      // callsign:failure APP-33333333 Model save failed
      return "APP-33333333";
    }
    throw new Error("save failed");
  }
}
`;

const CJS_RET_SRC = `
const enabled = process.env.ENABLED;
if (!enabled) return;

function run() {
  try {
    fetch("/api/cjs");
  } catch {
    // callsign:failure APP-44444444 CJS run failed
    return "APP-44444444";
  }
  throw new Error("cjs failed");
}

module.exports = { run };
`;

const FIXTURES: Record<string, string> = {
  "src/accessor.ts": ACCESSOR_SRC,
  "src/defer.ts": DEFER_SRC,
  "src/declare-dec.ts": DECLARE_DEC_SRC,
  "src/cjs-ret.cjs": CJS_RET_SRC,
};

let active: Fixture | null = null;
afterEach(() => {
  active?.cleanup();
  active = null;
});

describe("shared Babel parser compatibility", () => {
  it("parses all four reproduction fixtures across scanSource, failures, annotate, and exposure", () => {
    for (const [file, source] of Object.entries(FIXTURES)) {
      const scan = scanSource(file, source);
      expect(scan.sites.length, `${file} scanSource sites`).toBeGreaterThanOrEqual(2);

      const failures = scanFailureSource(file, source);
      expect(failures.counts.catchBlocks, `${file} catch blocks`).toBe(1);

      const lines = source.split("\n");
      const catchLine = lines.findIndex((l) => l.includes("} catch")) + 1;
      const catchCol = lines[catchLine - 1]!.indexOf("catch") + 1;
      const located = locate(file, source, catchLine, catchCol);
      expect(located.kind, `${file} annotate locate`).toBe("marked");

      const exp = analyzeSource(file, source, null, "APP");
      expect(exp.findings, `${file} exposure findings`).toHaveLength(1);
      expect(exp.findings[0]!.status, `${file} exposure status`).toBe("referenced");
    }
  });

  it("parses all four reproduction fixtures across scanProject, generate, and exposureReport", async () => {
    active = fixture(FIXTURES);
    const loaded = loadConfig(active.root);

    const scan = await scanProject(loaded);
    expect(scan.problems).toEqual([]);
    expect(scan.files.map((f) => f.file).sort()).toEqual(Object.keys(FIXTURES).sort());

    const gen = await generate(loaded, { dryRun: true });
    expect(gen.problems).toEqual([]);
    expect(gen.assigned).toHaveLength(4);

    const exp = await exposureReport(loaded);
    expect(exp.problems).toEqual([]);
    expect(exp.findings).toHaveLength(4);
    expect(exp.findings.every((f) => f.status === "referenced")).toBe(true);
  });

  it("preserves Stage 3 export @dec class, parameter decorators, and decorated abstract methods", () => {
    const stage3 = `
      function dec(target: unknown) { return target; }
      export @dec class Service {
        constructor(@Inject() readonly dep: string) {}
        run() { throw new Error("stage3"); }
      }
    `;
    const s1 = scanSource("src/stage3.ts", stage3);
    expect(s1.sites.map((s) => s.message)).toEqual(["stage3"]);

    const abstractDec = `
      function dec(): MethodDecorator { return () => {}; }
      abstract class Base {
        @dec()
        abstract handle(): void;
        fail() { throw new Error("abstract"); }
      }
    `;
    const s2 = scanSource("src/abstract.ts", abstractDec);
    expect(s2.sites.map((s) => s.message)).toEqual(["abstract"]);
  });

  it("supports top-level return in JS/CJS files and shown-code recoding in generate", async () => {
    const firstOnly = [
      "if (process.env.SKIP) return;",
      "function first() {",
      "  // callsign:failure APP-AAAAAAAA First failure",
      '  return "APP-AAAAAAAA";',
      "}",
      "module.exports = { first };",
    ].join("\n");

    active = fixture({ "src/dup.cjs": firstOnly });
    const loaded = loadConfig(active.root);
    await generate(loaded);

    const dupCjs = [
      "if (process.env.SKIP) return;",
      "function first() {",
      "  // callsign:failure APP-AAAAAAAA First failure",
      '  return "APP-AAAAAAAA";',
      "}",
      "function second() {",
      "  // callsign:failure APP-AAAAAAAA Second failure",
      '  return "APP-AAAAAAAA";',
      "}",
      "module.exports = { first, second };",
    ].join("\n");
    active.write("src/dup.cjs", dupCjs);

    const res = await generate(loaded, { fixDuplicates: true });
    expect(res.problems).toEqual([]);
    expect(res.recoded).toHaveLength(1);
    const updated = active.read("src/dup.cjs");
    const newCode = res.recoded[0]!.code;
    expect(newCode).not.toBe("APP-AAAAAAAA");
    // shownCodeRanges parsed the CJS file with top-level return and updated the shown string too.
    expect(updated).toContain(`return "${newCode}";`);
  });

  it("still throws on genuine syntax errors rather than masking them", () => {
    expect(() => parseAst("src/broken.ts", "export function ( {}")).toThrow();
    expect(() => scanSource("src/broken.ts", "const x = ;")).toThrow();
    expect(() => scanFailureSource("src/broken.ts", "try { x(); } catch (")).toThrow();
    expect(() => analyzeSource("src/broken.ts", "class {")).toThrow();
  });
});
