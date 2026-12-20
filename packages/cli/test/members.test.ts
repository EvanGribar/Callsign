import { afterEach, describe, expect, it } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

/** Errors thrown through an object of helpers: `errors.notFound()`, `new errors.Gone()`. */
let fx: Fixture;
afterEach(() => fx?.cleanup());

async function scan(files: Record<string, string>) {
  fx = fixture(files);
  const { json } = await fx.cli("scan", "--json");
  return {
    sites: json.sites.map((s: any) => `${s.file}:${s.line} ${s.kind}`),
    ambiguous: json.ambiguous.map((a: any) => `${a.file}:${a.line} ${a.reason}`),
  };
}

describe("member expressions", () => {
  it("follows an exported object of factories (the benchmark's E10 shape)", async () => {
    const r = await scan({
      "src/problems.ts":
        "export function notShippable(region: string): Error {\n  return new Error(`Cannot ship to ${region}`);\n}\n\nexport const problems = { notShippable };\n",
      "src/shipping.ts":
        'import { problems } from "./problems";\nexport function quote(r: string) {\n  throw problems.notShippable(r);\n}\n',
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual(["src/shipping.ts:3 Error"]);
  });

  it("follows namespace imports, inline methods, arrows, nested objects, classes and static methods", async () => {
    const r = await scan({
      "src/errors.ts": [
        "export class NotFound extends Error {}",
        "export function gone() { return new Error('gone'); }",
        "export const errors = Object.freeze({",
        "  missing(what: string) { return new NotFound(what); },",
        "  late: () => new RangeError('late'),",
        "  NotFound,",
        "  http: { teapot: () => new TypeError('teapot') },",
        "});",
        "export class Errors { static denied() { return new Error('denied'); } }",
      ].join("\n"),
      "src/app.ts": [
        'import * as ns from "./errors";',
        'import { errors, Errors } from "./errors";',
        "export function run(n: number) {",
        "  if (n === 1) throw ns.gone();",
        "  if (n === 2) throw new ns.NotFound('x');",
        "  if (n === 3) throw errors.missing('y');",
        "  if (n === 4) throw errors.late();",
        "  if (n === 5) throw new errors.NotFound('z');",
        "  if (n === 6) throw errors.http.teapot();",
        "  if (n === 7) throw Errors.denied();",
        "  if (n === 8) throw ns.errors['late']();",
        "}",
      ].join("\n"),
    });
    expect(r.ambiguous).toEqual([]);
    expect(r.sites).toEqual([
      "src/app.ts:4 Error",
      "src/app.ts:5 NotFound",
      "src/app.ts:6 NotFound",
      "src/app.ts:7 RangeError",
      "src/app.ts:8 NotFound",
      "src/app.ts:9 TypeError",
      "src/app.ts:10 Error",
      "src/app.ts:11 RangeError",
    ]);
  });

  it("reports objects it cannot trust as ambiguous", async () => {
    const r = await scan({
      "src/errors.ts": [
        "export const written = { a: () => new Error('a') };",
        "written.a = () => new Error('b');",
        "export const assigned = { a: () => new Error('a') };",
        "Object.assign(assigned, {});",
        "const base = { a: () => new Error('a') };",
        "export const spread = { ...base, b: () => new Error('b') };",
        "export let reassignable = { a: () => new Error('a') };",
        "export const notError = { a: () => 'nope' };",
        "export const clean = { a: () => new Error('a') };",
      ].join("\n"),
      "src/app.ts": [
        'import { written, assigned, spread, reassignable, notError, clean } from "./errors";',
        "const local = { a: () => new Error('a') };",
        "local.a = () => new Error('b');",
        "export function run(n: number, k: string, self: any) {",
        "  if (n === 1) throw written.a();",
        "  if (n === 2) throw assigned.a();",
        "  if (n === 3) throw spread.b();",
        "  if (n === 4) throw reassignable.a();",
        "  if (n === 5) throw notError.a();",
        "  if (n === 6) throw local.a();",
        "  if (n === 7) throw (local as any)[k]();",
        "  if (n === 8) throw self.errors.a();",
        "  if (n === 9) throw clean.missing();",
        "}",
      ].join("\n"),
    });
    expect(r.sites).toEqual([]);
    expect(r.ambiguous).toHaveLength(9);
    const at = (line: number) => r.ambiguous.find((a: string) => a.startsWith(`src/app.ts:${line} `));
    expect(at(5)).toMatch(/modified in src\/errors.ts/);
    expect(at(6)).toMatch(/modified in src\/errors.ts/);
    expect(at(7)).toMatch(/not an object literal or class/);
    expect(at(8)).toMatch(/no export named "reassignable"/);
    expect(at(9)).toMatch(/does not return a new error/);
    expect(at(10)).toMatch(/properties of `local` are assigned in this file/);
    expect(at(11)).toMatch(/not a name or a property of a name/);
    expect(at(12)).toMatch(/not an object literal or class/);
    expect(at(13)).toMatch(/no property `missing`/);
  });

  it("generate wraps a member call like any factory call", async () => {
    fx = fixture({
      "src/errors.ts": "export const errors = { gone: () => new Error('gone') };\n",
      "src/app.ts": 'import { errors } from "./errors";\nexport function run() {\n  throw errors.gone();\n}\n',
    });
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.assigned).toHaveLength(1);
    expect(fx.read("src/app.ts")).toMatch(/throw identify\(errors\.gone\(\), "APP-[0-9A-F]{8}"\)/);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });
});
