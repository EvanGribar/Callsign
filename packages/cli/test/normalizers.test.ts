import { expect, it } from "vitest";
import { scanSource } from "../src/scan.js";
import { fixture } from "./helpers.js";

it("follows static optional members and proven arrow defaults only", () => {
  const scan = (source: string) => scanSource("x.ts", source);
  const body = 'throw new (options?.Err ?? Fallback)("x");';
  const known = "const options = { Err: TypeError };";
  expect(scan(known + "((Fallback = Error) => {" + body + "})();").sites).toHaveLength(1);
  expect(scan(known + "((Fallback) => {" + body + "})(RangeError);").sites).toHaveLength(1);
  for (const s of [
    "function parse(options, Fallback = Error) {" + body + "}",
    known + "((Fallback = Error) => {" + body + "})(Unknown);",
    known + "options.Err = Unknown; ((Fallback = Error) => {" + body + "})();",
    known + "((Fallback) => {Fallback = Unknown;" + body + "})(Error);",
    "const options = {Err: Unknown}; ((Fallback = Error) => {" + body + "})();",
  ]) {
    expect(scan(s).sites, s).toEqual([]);
    expect(scan(s).ambiguous, s).toHaveLength(1);
  }
});

it("marks fresh returns once across files without wrapping the returned input", async () => {
  const fx = fixture({
    "src/a.ts": 'export function normalize(err) { if (err instanceof Error) return err; return new Error("fresh"); }',
    "src/z.ts":
      'import { normalize } from "./a"; export function run(e) { if (e) throw normalize(e); throw normalize(e); }',
  });
  try {
    const first = await fx.cli("generate", "--json");
    expect(first.json.assigned).toHaveLength(1);
    expect(fx.read("src/a.ts")).toContain('return err; return identify(new Error("fresh")');
    expect(fx.read("src/z.ts")).not.toContain("identify");
    expect((await fx.cli("generate", "--json")).json.filesChanged).toEqual([]);
    expect((await fx.cli("check")).code).toBe(0);
  } finally {
    fx.cleanup();
  }
});

it("leaves unknown constructors and mutable helper bindings alone", () => {
  const helper = "function normalize(err) { if (err) return err; return new Error(); }";
  for (const s of [
    helper.replace("new Error", "new Unknown") + "throw normalize(err);",
    helper + "normalize = other; throw normalize(err);",
    helper + "consume(normalize(err));",
  ]) {
    expect(scanSource("x.ts", s).sites).toEqual([]);
  }
});

it("uses an explicit Commander class allowlist without trusting unrelated exports", async () => {
  const fx = fixture(
    {
      "src/a.ts":
        'import { InvalidArgumentError as BadArg, Other } from "commander"; if (bad) throw new BadArg(); throw new Other();',
    },
    { namespace: "APP", include: ["src/**/*.ts"], packageErrors: { commander: { classes: ["InvalidArgumentError"] } } },
  );
  try {
    const { json } = await fx.cli("scan", "--json");
    expect(json.sites.map((s: { kind: string }) => s.kind)).toEqual(["InvalidArgumentError"]);
    expect(json.ambiguous).toHaveLength(1);
  } finally {
    fx.cleanup();
  }
});
