import { afterEach, describe, expect, it } from "vitest";
import { stripJsonComments } from "../src/aliases.js";
import { scanSource } from "../src/scan.js";
import { fixture, type Fixture } from "./helpers.js";

const sites = (src: string, file = "a.ts") => scanSource(file, src).sites.map((s) => [s.line, s.kind, s.message]);
const ambiguous = (src: string, file = "a.ts") => scanSource(file, src).ambiguous.map((a) => [a.line, a.reason]);

let fx: Fixture | undefined;
afterEach(() => {
  fx?.cleanup();
  fx = undefined;
});

const CONFIG = { namespace: "APP", include: ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"] };
const locs = (list: any[]) => list.map((s) => `${s.file}:${s.line}`);

describe("parsing", () => {
  it("parses TypeScript decorators, including parameter decorators and export @dec", () => {
    const src = `@Injectable()
export class UsersService {
  constructor(@Inject(TOKEN) private readonly repo: Repo) {}
  @Get(":id") find(@Param("id") id: string) { throw new Error("missing"); }
}
export @sealed class Other { m() { throw new TypeError("x"); } }`;
    expect(sites(src)).toEqual([
      [4, "Error", "missing"],
      [6, "TypeError", "x"],
    ]);
  });

  it("accepts a global declared beside an export of the same name", () => {
    const src = `declare global { var prisma: Client | undefined }
export const prisma = global.prisma ?? make();
function f() { throw new Error("x"); }`;
    expect(sites(src)).toEqual([[3, "Error", "x"]]);
  });

  it("still reports real syntax errors", async () => {
    fx = fixture({ "src/a.ts": "function (" }, CONFIG);
    const r = await fx.cli("scan", "--json");
    expect(r.json.problems.map((p: any) => p.file)).toEqual(["src/a.ts"]);
  });
});

describe("built-in errors", () => {
  it("recognizes AggregateError (message is the second argument) and DOMException", () => {
    const src = `function a(errs: Error[]) { throw new AggregateError(errs, "all failed"); }
function b() { throw AggregateError([], "none"); }
function c() { throw new DOMException("aborted", "AbortError"); }
function d() { throw DOMException("x"); }`;
    expect(sites(src)).toEqual([
      [1, "AggregateError", "all failed"],
      [2, "AggregateError", "none"],
      [3, "DOMException", "aborted"],
    ]);
    // DOMException cannot be called without new.
    expect(ambiguous(src).map(([line]) => line)).toEqual([4]);
  });
});

describe("errors built in a variable, conditionals and Object.assign", () => {
  it("identifies the initializer of a const that is thrown or rejected in the same function", () => {
    const src = `function a() {
  const err = new Error("a");
  (err as any).status = 404;
  throw err;
}
function b() {
  const err = new TypeError("b") as CodedError;
  return Promise.reject(err);
}
function c() {
  const err = new Error("c");
  if (Math.random()) throw err;
  throw err;
}`;
    expect(sites(src)).toEqual([
      [2, "Error", "a"],
      [7, "TypeError", "b"],
      [11, "Error", "c"],
    ]);
  });

  it("leaves shared, reassigned and caught values alone", () => {
    const src = `const TIMEOUT = new Error("timeout");
function a() { throw TIMEOUT; }
function b() { let err = new Error("b"); err = other(); throw err; }
function c() { try { run(); } catch (err) { throw err; } }
function d(err: Error) { throw err; }`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src)).toEqual([]);
  });

  it("identifies each branch of a conditional on its own", () => {
    const src = `function a(x: boolean, cause: Error) { throw x ? new TypeError("t") : new RangeError("r"); }
function b(cause: unknown) { throw cause instanceof Error ? cause : new Error("wrapped"); }`;
    expect(sites(src)).toEqual([
      [1, "TypeError", "t"],
      [1, "RangeError", "r"],
      [2, "Error", "wrapped"],
    ]);
  });

  it("reads Object.assign(<error>, props) as the error", () => {
    expect(sites(`function a() { throw Object.assign(new Error("a"), { status: 400 }); }`)).toEqual([[1, "Error", "a"]]);
    // A local Object is not the global.
    expect(sites(`const Object = { assign: (a: any, b: any) => b };\nfunction a() { throw Object.assign(new Error("a"), {}); }`)).toEqual([]);
  });

  it("wraps the initializer when generating, and check passes", async () => {
    fx = fixture(
      {
        "src/a.ts": `export function a() {\n  const err = new Error("a");\n  (err as any).code = 1;\n  throw err;\n}\nexport function b(x: boolean) {\n  throw x ? new TypeError("t") : new RangeError("r");\n}\n`,
      },
      CONFIG,
    );
    const r = await fx.cli("generate", "--json");
    expect(r.json.assigned.map((s: any) => [s.line, s.kind])).toEqual([
      [2, "Error"],
      [7, "TypeError"],
      [7, "RangeError"],
    ]);
    const text = fx.read("src/a.ts");
    expect(text).toMatch(/const err = identify\(new Error\("a"\), "APP-[0-9A-F]{8}"\);/);
    expect(text).toMatch(/throw x \? identify\(new TypeError\("t"\), "APP-[0-9A-F]{8}"\) : identify\(new RangeError\("r"\), "APP-[0-9A-F]{8}"\);/);
    expect(text).toMatch(/throw err;/);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
    expect((await fx.cli("generate", "--json")).json.assigned).toEqual([]);
  });
});

describe("error factories", () => {
  it("follows a const created in the factory, conditional returns and Object.assign", () => {
    const src = `function a(msg: string) {
  const error = new TypeError(msg) as CodedError;
  error.code = "E_INVALID";
  return error;
}
const b = (status: number) => (status >= 500 ? new RangeError("server") : new TypeError("client"));
function c(msg: string) { return Object.assign(new Error(msg), { expose: true }); }
throw a("x");
throw b(500);
throw c("x");`;
    expect(sites(src)).toEqual([
      [8, "TypeError", null],
      [9, null, null],
      [10, "Error", null],
    ]);
  });

  it("does not trust a factory that returns an object created outside it", () => {
    const src = `const SHARED = new Error("shared");
function a() { const e = SHARED; return e; }
function b() { return SHARED; }
throw a();
throw b();`;
    expect(sites(src)).toEqual([]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([4, 5]);
  });

  it("accepts a switch whose cases all return, with a default and no break", () => {
    const src = `function a(s: number) {
  switch (s) {
    case 404: return new RangeError("missing");
    case 400:
    case 422: return new TypeError("bad");
    default: return new Error("other");
  }
}
function b(s: number) {
  switch (s) {
    case 1: return new Error("1");
  }
}
function c(s: number) {
  switch (s) {
    case 1: for (;;) { break; }
    default: return new Error("d");
  }
}
throw a(1);
throw b(1);
throw c(1);`;
    expect(sites(src).map(([line]) => line)).toEqual([20]);
    expect(ambiguous(src).map(([line]) => line)).toEqual([21, 22]);
  });

  it("ignores breaks inside nested functions, classes, and object methods in switch cases", () => {
    const src = `function nestedBoundaries(s: number) {
  switch (s) {
    case 1: {
      function inner() { for (;;) { break; } }
      inner();
      return new RangeError("fn-decl");
    }
    case 2: {
      const fn = () => { for (;;) { break; } };
      fn();
      return new TypeError("arrow");
    }
    case 3: {
      const expr = function () { for (;;) { break; } };
      expr();
      return new Error("fn-expr");
    }
    case 4: {
      class C { m() { for (;;) { break; } } }
      new C().m();
      return new Error("class-decl");
    }
    case 5: {
      const K = class { m() { for (;;) { break; } } };
      new K().m();
      return new Error("class-expr");
    }
    case 6: {
      const o = { m() { for (;;) { break; } } };
      o.m();
      return new Error("obj-method");
    }
    default:
      return new Error("default");
  }
}
throw nestedBoundaries(1);`;
    expect(sites(src).map(([line]) => line)).toEqual([37]);
    expect(ambiguous(src)).toEqual([]);
  });
});

describe("errors from packages", () => {
  it("recognizes known package error classes and factories", () => {
    const src = `import { NotFoundException, BadRequestException } from "@nestjs/common";
import { TRPCError } from "@trpc/server";
import { HTTPException } from "hono/http-exception";
import createError from "http-errors";
import * as Boom from "@hapi/boom";
import BoomDefault from "@hapi/boom";
import { GraphQLError } from "graphql";
function f(n: number) {
  if (n === 1) throw new NotFoundException("user");
  if (n === 2) throw new TRPCError({ code: "NOT_FOUND" });
  if (n === 3) throw new HTTPException(401, { message: "no" });
  if (n === 4) throw createError(404, "gone");
  if (n === 5) throw new createError.NotFound("x");
  if (n === 6) throw Boom.notFound("x");
  if (n === 7) throw BoomDefault.badRequest("x");
  if (n === 8) throw new GraphQLError("x");
  throw new BadRequestException();
}`;
    expect(sites(src).map(([line, kind]) => [line, kind])).toEqual([
      [9, "NotFoundException"],
      [10, "TRPCError"],
      [11, "HTTPException"],
      [12, "HttpError"],
      [13, "NotFound"],
      [14, "Boom"],
      [15, "Boom"],
      [16, "GraphQLError"],
      [17, "BadRequestException"],
    ]);
  });

  it("follows CommonJS require of a package and classes that extend a package error", () => {
    const src = `const createError = require("http-errors");
const { HttpException } = require("@nestjs/common");
class PaymentRequired extends HttpException {}
class Gone extends createError.Gone {}
function f(n) {
  if (n === 1) throw createError(400);
  if (n === 2) throw new PaymentRequired("pay", 402);
  throw new Gone();
}`;
    expect(sites(src, "a.cjs").map(([line, kind]) => [line, kind])).toEqual([
      [6, "HttpError"],
      [7, "PaymentRequired"],
      [8, "Gone"],
    ]);
  });

  it("reports other package exports as ambiguous, with a hint", () => {
    const src = `import { Thing } from "@nestjs/common";
import { make } from "some-lib";
function f() { throw new Thing(); }
function g() { throw make(); }`;
    const reasons = ambiguous(src);
    expect(reasons.map(([line]) => line)).toEqual([3, 4]);
    expect(reasons[0]![1]).toMatch(/"@nestjs\/common", and `Thing` is not a known error class of that package \(add it to packageErrors/);
  });

  it("uses packageErrors from the config", async () => {
    fx = fixture(
      {
        "src/a.ts": `import { AcmeError, acmeError } from "@acme/errors";\nimport acme from "@acme/errors";\nexport function f(n: number) {\n  if (n) throw new AcmeError("x");\n  if (n > 1) throw acme.fail();\n  throw acmeError("y");\n}\n`,
      },
      { ...CONFIG, packageErrors: { "@acme/errors": { classes: ["AcmeError"], factories: ["acmeError", "default.fail"] } } },
    );
    const r = await fx.cli("scan", "--json");
    expect(r.json.sites.map((s: any) => [s.line, s.kind])).toEqual([
      [4, "AcmeError"],
      [5, null],
      [6, null],
    ]);
    expect(r.json.ambiguous).toEqual([]);
  });
});

describe("error class factories", () => {
  it("recognizes classes made by @fastify/error, with or without new, kind from the name", () => {
    const src = `const createError = require("@fastify/error");
const NotFound = createError("NOT_FOUND", "Not found", 404);
const codes = { BAD: createError("BAD", "Bad %s", 400, TypeError) };
class Teapot extends NotFound {}
function f(n) {
  if (n === 1) throw new NotFound();
  if (n === 2) throw NotFound();
  if (n === 3) throw new codes.BAD("x");
  if (n === 4) throw new Teapot();
  throw codes.BAD("y");
}`;
    expect(sites(src, "a.cjs").map(([line, kind]) => [line, kind])).toEqual([
      [6, "NotFound"],
      [7, "NotFound"],
      [8, "BAD"],
      [9, "Teapot"],
      [10, "BAD"],
    ]);
  });

  it("follows the Fastify layout: module.exports = codes, destructured require with ...rest, destructuring a local", async () => {
    fx = fixture(
      {
        "src/errors.js": `const createError = require("@fastify/error");
const codes = {
  E_ONE: createError("E_ONE", "one"),
  E_TWO: createError("E_TWO", "two"),
};
module.exports = codes;
module.exports.helper = function helper() {};
`,
        "src/a.js": `const { E_ONE } = require("./errors");
const { helper, ...errorCodes } = require("./errors");
const { E_TWO } = errorCodes;
function f(n) {
  if (n === 1) throw new E_ONE();
  if (n === 2) throw new errorCodes.E_TWO();
  if (n === 3) throw new E_TWO();
  throw new errorCodes.helper();
}
`,
      },
      CONFIG,
    );
    const r = await fx.cli("scan", "--json");
    expect(r.json.sites.map((s: any) => [s.line, s.kind])).toEqual([
      [5, "E_ONE"],
      [6, "E_TWO"],
      [7, "E_TWO"],
    ]);
    expect(r.json.ambiguous.map((a: any) => [a.line, a.reason])).toEqual([[8, "`helper` is left out of the object by `...rest`"]]);
  });

  it("recognizes ts-custom-error, verror and FastifyError", () => {
    const src = `import { customErrorFactory, CustomError } from "ts-custom-error";
import VError from "verror";
import { FastifyError } from "@fastify/error";
const Http = customErrorFactory(function Http(code: number) { this.code = code; });
class Mine extends CustomError {}
function f(n: number) {
  if (n === 1) throw Http(404);
  if (n === 2) throw new Mine();
  if (n === 3) throw new VError("x");
  if (n === 4) throw new VError.WError("y");
  throw new FastifyError();
}`;
    expect(sites(src).map(([line, kind]) => [line, kind])).toEqual([
      [7, "Http"],
      [8, "Mine"],
      [9, "VError"],
      [10, "WError"],
      [11, "FastifyError"],
    ]);
  });

  it("recognizes zod, restify-errors, @feathersjs/errors and apollo-server-errors, and nothing else from those packages", () => {
    const src = `import { ZodError } from "zod";
import * as z from "zod";
import { NotFoundError } from "restify-errors";
import { NotFound } from "@feathersjs/errors";
import * as apollo from "apollo-server-errors";
import { toApolloError } from "apollo-server-errors";
import { somethingElse } from "restify-errors";
class Mine extends NotFoundError {}
function f(n: number) {
  if (n === 1) throw new ZodError([]);
  if (n === 2) throw new z.ZodError([]);
  if (n === 3) throw new NotFoundError("x");
  if (n === 4) throw new NotFound("y");
  if (n === 5) throw new apollo.UserInputError("z");
  if (n === 6) throw new Mine("m");
  if (n === 7) throw toApolloError(new Error("w"));
  throw new somethingElse();
}`;
    expect(sites(src).map(([line, kind]) => [line, kind])).toEqual([
      [10, "ZodError"],
      [11, "ZodError"],
      [12, "NotFoundError"],
      [13, "NotFound"],
      [14, "UserInputError"],
      [15, "Mine"],
    ]);
    // A function of a known package that is not in the table is never assumed to create a fresh error.
    expect(ambiguous(src).map(([line]) => line)).toEqual([16, 17]);
  });

  it("leaves unknown factories, reassigned classes and objects that are written to ambiguous", () => {
    const src = `import { make } from "some-lib";
import createError from "@fastify/error";
const A = make("A");
let B = createError("B", "b");
B = createError("B2", "b2");
const codes = { C: createError("C", "c") };
codes.C = class extends Error {};
const { D } = codes;
function f(n: number) {
  if (n === 1) throw new A();
  if (n === 2) throw new B();
  if (n === 3) throw new codes.C();
  throw new D();
}`;
    const reasons = ambiguous(src);
    expect(reasons.map(([line]) => line)).toEqual([10, 11, 12, 13]);
    expect(reasons[0]![1]).toMatch(/`A` holds the result of `make\(...\)`: .*"some-lib", and `make` is not a known error class factory/);
    expect(reasons[1]![1]).toMatch(/`B` is reassigned/);
    expect(reasons[3]![1]).toMatch(/properties of `codes` are assigned/);
  });

  it("uses classFactories from packageErrors, and needs new for those", async () => {
    fx = fixture(
      {
        "src/a.ts": `import { defineError } from "@acme/errors";\nconst Oops = defineError("OOPS");\nexport function f(n: number) {\n  if (n) throw new Oops();\n  throw Oops();\n}\n`,
      },
      { ...CONFIG, packageErrors: { "@acme/errors": { classFactories: ["defineError"] } } },
    );
    const r = await fx.cli("scan", "--json");
    expect(r.json.sites.map((s: any) => [s.line, s.kind])).toEqual([[4, "Oops"]]);
    expect(r.json.ambiguous.map((a: any) => [a.line, a.reason])).toEqual([[5, "`Oops` is an error class from `defineError(...)`; call it with `new`"]]);
  });
});

describe("TypeScript path aliases", () => {
  const errorsFile = `export class NotFoundError extends Error {}\nexport const notFound = (what: string) => new NotFoundError(what);\n`;

  it("follows paths and baseUrl from tsconfig.json (with comments and trailing commas)", async () => {
    fx = fixture(
      {
        "tsconfig.json": `{
  // Comments and trailing commas are allowed in tsconfig.
  "compilerOptions": {
    "baseUrl": ".",
    /* aliases */
    "paths": { "@/*": ["./src/*"], "~lib/*": ["./src/lib/*",], },
  },
}`,
        "src/lib/errors.ts": errorsFile,
        "src/a.ts": `import { NotFoundError } from "@/lib/errors";\nimport { notFound } from "~lib/errors";\nimport * as errors from "src/lib/errors";\nexport function f(n: number) {\n  if (n) throw new NotFoundError("a");\n  if (n > 1) throw errors.notFound("c");\n  throw notFound("b");\n}\n`,
      },
      CONFIG,
    );
    const r = await fx.cli("scan", "--json");
    expect(r.json.sites.filter((s: any) => s.file === "src/a.ts").map((s: any) => [s.line, s.kind])).toEqual([
      [5, "NotFoundError"],
      [6, "NotFoundError"],
      [7, "NotFoundError"],
    ]);
    expect(r.json.ambiguous).toEqual([]);
  });

  it("uses each file's nearest config, follows relative extends, and explains aliases that lead nowhere", async () => {
    fx = fixture(
      {
        "tsconfig.base.json": `{ "compilerOptions": { "paths": { "@shared/*": ["./src/shared/*"] } } }`,
        "src/app/tsconfig.json": `{ "extends": "../../tsconfig.base.json", "compilerOptions": {} }`,
        "src/shared/errors.ts": errorsFile,
        "src/app/a.ts": `import { NotFoundError } from "@shared/errors";\nimport { Missing } from "@shared/missing";\nexport function f(n: number) {\n  if (n) throw new Missing();\n  throw new NotFoundError("a");\n}\n`,
        "src/other.ts": `import { NotFoundError } from "@shared/errors";\nexport function g() { throw new NotFoundError("b"); }\n`,
      },
      CONFIG,
    );
    const r = await fx.cli("scan", "--json");
    expect(locs(r.json.sites)).toEqual(["src/app/a.ts:5"]);
    expect(r.json.ambiguous.map((a: any) => [`${a.file}:${a.line}`, a.reason])).toEqual([
      ["src/app/a.ts:4", expect.stringMatching(/"@shared\/missing", a path alias that does not lead to a scanned file/)],
      // src/other.ts has no tsconfig of its own, so @shared is a package name there.
      ["src/other.ts:2", expect.stringMatching(/imported from "@shared\/errors", and `NotFoundError` is not a known error class/)],
    ]);
  });

  it("can point at a specific tsconfig, or turn aliases off", async () => {
    const files = {
      "config/tsconfig.app.json": `{ "compilerOptions": { "paths": { "@/*": ["../src/*"] } } }`,
      "src/errors.ts": errorsFile,
      "src/a.ts": `import { NotFoundError } from "@/errors";\nexport function f() { throw new NotFoundError("a"); }\n`,
    };
    fx = fixture(files, { ...CONFIG, tsconfig: "config/tsconfig.app.json" });
    expect(locs((await fx.cli("scan", "--json")).json.sites)).toEqual(["src/a.ts:2"]);
    fx.cleanup();
    fx = fixture({ ...files, "tsconfig.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }` }, { ...CONFIG, tsconfig: false });
    const off = await fx.cli("scan", "--json");
    expect(off.json.sites).toEqual([]);
    expect(locs(off.json.ambiguous)).toEqual(["src/a.ts:2"]);
  });

  it("ignores a tsconfig that is not a JSON object", async () => {
    fx = fixture(
      {
        "tsconfig.json": "null",
        "src/a.ts": `import { NotFoundError } from "@/lib/errors";\nexport function f() { throw new NotFoundError("a"); }\n`,
      },
      CONFIG,
    );
    const r = await fx.cli("scan", "--json");
    expect(r.code).toBe(0);
    expect(r.json.problems).toEqual([]);
    expect(r.json.ambiguous.map((a: any) => [`${a.file}:${a.line}`, a.reason])).toEqual([
      ["src/a.ts:2", expect.stringMatching(/imported from "@\/lib\/errors", and `NotFoundError` is not a known error class/)],
    ]);
  });

  it("keeps built-in packages and packageErrors working when baseUrl is set", async () => {
    fx = fixture(
      {
        "tsconfig.json": `{ "compilerOptions": { "baseUrl": "." } }`,
        "src/lib/errors.ts": errorsFile,
        "src/a.ts": `import { NotFoundException } from "@nestjs/common";\nimport { defineError } from "@acme/errors";\nimport { NotFoundError } from "src/lib/errors";\nconst Oops = defineError("OOPS");\nexport function f(n: number) {\n  if (n === 1) throw new NotFoundException();\n  if (n === 2) throw new Oops();\n  throw new NotFoundError("x");\n}\n`,
      },
      { ...CONFIG, packageErrors: { "@acme/errors": { classFactories: ["defineError"] } } },
    );
    const r = await fx.cli("scan", "--json");
    expect(r.json.sites.map((s: any) => [s.line, s.kind])).toEqual([
      [6, "NotFoundException"],
      [7, "Oops"],
      [8, "NotFoundError"],
    ]);
    expect(r.json.ambiguous).toEqual([]);
  });

  it("merges array extends entries instead of keeping only the last", async () => {
    fx = fixture(
      {
        "tsconfig.paths.json": `{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } } }`,
        "tsconfig.base.json": `{ "compilerOptions": { "strict": true } }`,
        "tsconfig.json": `{ "extends": ["./tsconfig.paths.json", "./tsconfig.base.json"] }`,
        "src/errors.ts": errorsFile,
        "src/a.ts": `import { NotFoundError } from "@/errors";\nexport function f() { throw new NotFoundError("a"); }\n`,
      },
      CONFIG,
    );
    const r = await fx.cli("scan", "--json");
    expect(locs(r.json.sites)).toEqual(["src/a.ts:2"]);
    expect(r.json.ambiguous).toEqual([]);
  });

  it("follows bare . and .. imports as relative imports", async () => {
    fx = fixture(
      {
        "src/errors/index.ts": errorsFile,
        "src/errors/a.ts": `import { NotFoundError } from ".";\nexport function f() { throw new NotFoundError("a"); }\n`,
        "src/errors/deep/b.ts": `import { NotFoundError } from "..";\nexport function g() { throw new NotFoundError("b"); }\n`,
      },
      CONFIG,
    );
    const r = await fx.cli("scan", "--json");
    expect(locs(r.json.sites)).toEqual(["src/errors/a.ts:2", "src/errors/deep/b.ts:2"]);
    expect(r.json.ambiguous).toEqual([]);
  });

  it("strips comments without touching strings", () => {
    expect(JSON.parse(stripJsonComments(`{ "a": "http://x // y", /* c */ "b": [1, 2,], }`))).toEqual({ a: "http://x // y", b: [1, 2] });
  });
});

describe("callsign-ignore and strict mode", () => {
  const files = {
    "src/a.ts": `export function f(x: any) {\n  if (x) throw x.makeError();\n  // callsign-ignore: rethrown from the SDK\n  if (x > 1) throw x.other();\n  throw new Error("plain");\n}\n`,
  };

  it("skips a location with a callsign-ignore comment above it", () => {
    const s = scanSource("src/a.ts", files["src/a.ts"]);
    expect(s.ambiguous.map((a) => a.line)).toEqual([2]);
    expect(s.sites.map((x) => x.line)).toEqual([5]);
  });

  it("check passes on ambiguous locations by default and fails with --strict", async () => {
    fx = fixture(files, CONFIG);
    await fx.cli("generate");
    const normal = await fx.cli("check", "--json");
    expect(normal.json).toMatchObject({ ok: true, strict: false, summary: { ambiguous: 1 } });
    expect((await fx.cli("check")).out).toMatch(/1 ambiguous locations were not checked/);

    const strict = await fx.cli("check", "--strict", "--json");
    expect(strict.code).toBe(1);
    expect(strict.json.ok).toBe(false);
    expect(strict.json.strict).toBe(true);
    expect(strict.json.autoFixable).toBe(false);
    expect(strict.json.issues).toEqual([
      expect.objectContaining({
        type: "unresolved-error",
        file: "src/a.ts",
        line: 4, // generate added the runtime import above it
        fix: expect.objectContaining({ action: "resolve-unresolved-error", autoFixable: false, command: null }),
      }),
    ]);
  });

  it("reads strict from the config, and passes once the location is ignored", async () => {
    fx = fixture(files, { ...CONFIG, strict: true });
    await fx.cli("generate");
    expect((await fx.cli("check", "--json")).json.ok).toBe(false);
    fx.write("src/a.ts", fx.read("src/a.ts").replace("  if (x) throw x.makeError();", "  // callsign-ignore\n  if (x) throw x.makeError();"));
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });
});
