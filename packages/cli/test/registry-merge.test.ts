import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { conflictSides, reconcile, serializeRegistry } from "../src/registry.js";
import { fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

const file = (code: string, message: string) =>
  `import { identify } from "@callsign/runtime";\nexport function f() {\n  throw identify(new Error("${message}"), "${code}");\n}\n`;

describe("registry merge conflicts", () => {
  it("generate resolves a real git conflict in the registry, keeping both branches' codes", async () => {
    // Hand-written codes that sort next to each other, so both branches insert at the same spot.
    fx = fixture({ "src/a.ts": file("APP-00000001", "a"), "src/z.ts": file("APP-FFFFFFFF", "z") });
    expect((await fx.cli("generate")).code).toBe(0);
    git(fx.root, "init", "-q", "-b", "main");
    git(fx.root, "add", ".");
    git(fx.root, "commit", "-qm", "base");

    git(fx.root, "checkout", "-qb", "alice");
    fx.write("src/alice.ts", file("APP-11111111", "alice"));
    await fx.cli("generate");
    git(fx.root, "add", ".");
    git(fx.root, "commit", "-qm", "alice");

    git(fx.root, "checkout", "-q", "main");
    git(fx.root, "checkout", "-qb", "bob");
    fx.write("src/bob.ts", file("APP-22222222", "bob"));
    await fx.cli("generate");
    git(fx.root, "add", ".");
    git(fx.root, "commit", "-qm", "bob");

    expect(() => git(fx.root, "merge", "-q", "alice")).toThrow();
    expect(fx.read(".callsign/errors.json")).toContain("<<<<<<<");

    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(1);
    expect(check.json.issues).toEqual([
      expect.objectContaining({
        type: "registry-conflict",
        fix: expect.objectContaining({ action: "generate", autoFixable: true }),
      }),
    ]);
    expect(check.json.autoFixable).toBe(true);

    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(gen.json.registry.resolvedConflict).toBe(true);
    const registry = JSON.parse(fx.read(".callsign/errors.json"));
    expect(Object.keys(registry.errors)).toEqual(["APP-00000001", "APP-11111111", "APP-22222222", "APP-FFFFFFFF"]);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });

  it("keeps a code that only one side retired, as retired, so it is never reused", async () => {
    fx = fixture({ "src/a.ts": file("APP-00000001", "a") });
    const base = (errors: object) => JSON.stringify({ schemaVersion: 1, namespace: "APP", errors }, null, 2);
    const a = { status: "active", file: "src/a.ts", symbol: "f", kind: "Error", message: "a" };
    const old = { status: "retired", file: "src/old.ts", symbol: "g", kind: "Error", message: "old" };
    fx.write(
      ".callsign/errors.json",
      `<<<<<<< HEAD\n${base({ "APP-00000001": a })}\n||||||| base\n${base({})}\n=======\n${base({ "APP-00000001": a, "APP-0000000F": old })}\n>>>>>>> other\n`,
    );
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.registry.resolvedConflict).toBe(true);
    expect(JSON.parse(fx.read(".callsign/errors.json")).errors["APP-0000000F"].status).toBe("retired");
  });

  it("splits default and diff3 conflict styles into both sides", () => {
    expect(conflictSides("a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> x\nd\n")).toEqual(["a\nb\nd\n", "a\nc\nd\n"]);
    expect(conflictSides("<<<<<<< HEAD\nb\n||||||| base\nz\n=======\nc\n>>>>>>> x\n")).toEqual(["b\n", "c\n"]);
    expect(conflictSides("{}\n")).toBeNull();
    expect(() => conflictSides("<<<<<<< HEAD\nb\n")).toThrow(/unbalanced/);
  });
});

describe("registry $schema preservation (#155)", () => {
  it("preserves optional $schema in serializeRegistry and omits it when absent", () => {
    const schemaUrl = "https://callsign.dev/schemas/errors-v1.json";
    const withSchema = serializeRegistry({
      $schema: schemaUrl,
      schemaVersion: 1,
      namespace: "APP",
      errors: {},
    });
    expect(JSON.parse(withSchema).$schema).toBe(schemaUrl);
    expect(Object.keys(JSON.parse(withSchema))).toEqual(["$schema", "schemaVersion", "namespace", "errors"]);

    const withoutSchema = serializeRegistry({
      schemaVersion: 1,
      namespace: "APP",
      errors: {},
    });
    expect("$schema" in JSON.parse(withoutSchema)).toBe(false);
    expect(Object.keys(JSON.parse(withoutSchema))).toEqual(["schemaVersion", "namespace", "errors"]);
  });

  it("preserves $schema across reconcile and generate", async () => {
    const schemaUrl = "https://callsign.dev/schemas/errors-v1.json";
    const { registry } = reconcile("APP", [], { $schema: schemaUrl, schemaVersion: 1, namespace: "APP", errors: {} });
    expect(registry.$schema).toBe(schemaUrl);

    fx = fixture({
      "src/a.ts": file("APP-00000001", "a"),
      ".callsign/errors.json":
        JSON.stringify({ $schema: schemaUrl, schemaVersion: 1, namespace: "APP", errors: {} }, null, 2) + "\n",
    });
    const gen = await fx.cli("generate", "--json");
    expect(gen.code).toBe(0);
    expect(JSON.parse(fx.read(".callsign/errors.json")).$schema).toBe(schemaUrl);
  });
});
