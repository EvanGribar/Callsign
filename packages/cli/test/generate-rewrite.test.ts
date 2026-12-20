import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const REGISTRY = ".callsign/errors.json";
const CODE = "APP-[0-9A-F]{8}";

describe("generate rewrites nested sites without dropping an edit", () => {
  it("wraps an error that sits inside another error's arguments", async () => {
    fx = fixture({
      "src/a.ts": `export async function f(load: () => Promise<number>) {
  throw new Error("outer", {
    cause: await load().catch(() => Promise.reject(new Error("inner"))),
  });
}
`,
    });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    expect(r.json.skipped).toEqual([]);
    expect(r.json.assigned).toHaveLength(2);
    const out = fx.read("src/a.ts");
    expect(out).toMatch(
      new RegExp(
        `identify\\(new Error\\("outer", \\{[^]*Promise\\.reject\\(identify\\(new Error\\("inner"\\), "${CODE}"\\)\\)[^]*\\}\\), "${CODE}"\\);`,
      ),
    );
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("recodes a duplicated code that is nested inside a new wrap", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";\nexport function a() {\n  throw identify(new Error("a"), "APP-00000001");\n}\n`,
    });
    await fx.cli("generate");
    const first = /"(APP-[0-9A-F]{8})"/.exec(fx.read("src/a.ts"))![1]!;
    fx.write(
      "src/b.ts",
      `import { identify } from "@callsign/runtime";
export function b() {
  throw new Error("outer", { cause: identify(new Error("a"), "${first}") });
}
`,
    );
    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(0);
    expect(r.json.skipped).toEqual([]);
    const out = fx.read("src/b.ts");
    expect(out).not.toContain(first);
    expect(out).toMatch(
      new RegExp(
        `identify\\(new Error\\("outer", \\{ cause: identify\\(new Error\\("a"\\), "${CODE}"\\) \\}\\), "${CODE}"\\)`,
      ),
    );
    expect((await fx.cli("check")).code).toBe(0);
  });
});

describe("generate keeps an unspaced failure mark readable", () => {
  it("separates the new code from a label stuck to the intent bracket", async () => {
    fx = fixture({
      "src/a.ts": `export function f() {\n  // callsign:failure[user-facing]Sync failed\n  return 1;\n}\n`,
    });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    expect(r.json.skipped).toEqual([]);
    expect(fx.read("src/a.ts")).toMatch(new RegExp(`// callsign:failure\\[user-facing\\] ${CODE} Sync failed\\n`));
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("does not add a trailing space when nothing follows the marker", async () => {
    fx = fixture({
      "src/a.ts": `export function f() {\n  // callsign:failure[internal]\n  /* callsign:failure[internal]*/\n  return 1;\n}\n`,
    });
    expect((await fx.cli("generate", "--json")).code).toBe(0);
    expect(fx.read("src/a.ts")).toMatch(
      new RegExp(`// callsign:failure\\[internal\\] ${CODE}\\n {2}/\\* callsign:failure\\[internal\\] ${CODE}\\*/\\n`),
    );
  });
});

describe("generate --fix-reused reporting", () => {
  const throwing = (code: string, msg: string, name: string) =>
    `import { identify } from "@callsign/runtime";\nexport function ${name}() {\n  throw identify(new Error("${msg}"), "${code}");\n}\n`;

  async function retire(code: string) {
    fx = fixture({ "src/old.ts": throwing(code, "old", "old") });
    await fx.cli("generate");
    fx.remove("src/old.ts");
    await fx.cli("generate");
    expect(JSON.parse(fx.read(REGISTRY)).errors[code]).toMatchObject({ status: "retired" });
  }

  it("a retired code carried by several errors is fully fixed by --fix-reused alone", async () => {
    await retire("APP-00000002");
    fx.write("src/b.ts", throwing("APP-00000002", "b", "b"));
    fx.write("src/c.ts", throwing("APP-00000002", "c", "c"));
    const r = await fx.cli("generate", "--fix-reused", "--json");
    expect(r.json.recodedReused).toHaveLength(2);
    expect(r.json.duplicates).toEqual([]);
    expect(r.json.reused).toEqual([]);
    expect(r.code).toBe(0);
    expect((await fx.cli("check", "--json")).json.ok).toBe(true);
  });

  it("reused sites on one line are told apart, and a site that cannot be recoded says why", async () => {
    await retire("APP-00000002");
    fx.write(
      "src/b.ts",
      `import { identify } from "@callsign/runtime";
export const f = (a: boolean) => { if (a) throw identify(new Error("x"), "APP-00000002"); throw identify(new Error("y"), "APP-0000000\\x32"); };
`,
    );
    const r = await fx.cli("generate", "--fix-reused", "--json");
    expect(r.json.recodedReused).toHaveLength(1);
    expect(r.json.reused).toHaveLength(1);
    expect(r.json.reused[0].reason).toMatch(/plain string literal/);
    expect(r.code).toBe(1);
  });
});

describe("generate inserts the import with care", () => {
  it("keeps CRLF line endings", async () => {
    fx = fixture({
      "src/a.ts": `import { db } from "./db";\r\nexport function f() {\r\n  throw new Error("x");\r\n}\r\n`,
      "src/b.ts": `export function g() {\r\n  throw new Error("y");\r\n}\r\n`,
    });
    await fx.cli("generate");
    for (const f of ["src/a.ts", "src/b.ts"]) {
      const out = fx.read(f);
      expect(out).toContain('import { identify } from "@callsign/runtime";');
      expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    }
    expect(fx.read("src/b.ts")).toMatch(/^import \{ identify \} from "@callsign\/runtime";\r\n\r\nexport function g/);
  });

  it("does not separate leading comments from the statement they belong to", async () => {
    fx = fixture({
      "src/a.ts": `// Copyright header\n\n// @ts-expect-error legacy\n/** The loader. */\nexport function f() {\n  throw new Error("x");\n}\n`,
    });
    await fx.cli("generate");
    expect(fx.read("src/a.ts")).toMatch(
      /^\/\/ Copyright header\n\nimport \{ identify \} from "@callsign\/runtime";\n\n\/\/ @ts-expect-error legacy\n\/\*\* The loader\. \*\/\nexport function f/,
    );
  });

  it("emits an ESM import in a .cts file even when it has `import type`", async () => {
    fx = fixture({
      "src/a.cts": `import type { Foo } from "./foo";\nexport function f(): Foo {\n  throw new Error("x");\n}\n`,
    });
    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    const out = fx.read("src/a.cts");
    expect(out).toContain('import { identify } from "@callsign/runtime";');
    expect(out).not.toContain('require("@callsign/runtime")');
    expect((await fx.cli("check")).code).toBe(0);
  });
});

describe("generate rejects registry namespace mismatch (#151)", () => {
  it("fails with registry-invalid before modifying source files or reconciling the registry", async () => {
    const source = `export function f() {\n  throw new Error("boom");\n}\n`;
    const foreign =
      JSON.stringify(
        {
          schemaVersion: 1,
          namespace: "SHOP",
          errors: {
            "SHOP-00000001": { status: "active", file: "src/other.ts", symbol: "g", kind: "Error", message: "other" },
          },
        },
        null,
        2,
      ) + "\n";
    fx = fixture({
      "src/a.ts": source,
      [REGISTRY]: foreign,
    });

    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(2);
    expect(r.json.ok).toBe(false);
    expect(r.json.error.type).toBe("registry-invalid");
    expect(r.json.error.message).toBe("Registry namespace SHOP does not match config namespace APP");
    expect(fx.read("src/a.ts")).toBe(source);
    expect(fx.read(REGISTRY)).toBe(foreign);
  });
});

describe("generate preserves cross-file fresh branches during rewrite verification", () => {
  it("instruments unrelated sites and skips only a shadowed cross-file helper site", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";
export function toError(err: unknown, identify?: (x: unknown) => void) {
  if (err instanceof Error) return err;
  return new Error("shadowed-helper");
}
export function fail() {
  throw new Error("unrelated");
}
`,
      "src/b.ts": `import { toError } from "./a";
export function run(err: unknown) {
  throw toError(err);
}
`,
    });

    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(1);
    expect(r.json.assigned.map((s: { message: string }) => s.message)).toEqual(["unrelated"]);
    expect(r.json.skipped).toEqual([
      expect.objectContaining({
        file: "src/a.ts",
        line: 4,
        reason: expect.stringContaining("shadowed"),
      }),
    ]);

    const outA = fx.read("src/a.ts");
    expect(outA).toContain('return new Error("shadowed-helper");');
    expect(outA).toMatch(new RegExp(`throw identify\\(new Error\\("unrelated"\\), "${CODE}"\\);`));

    const chk = await fx.cli("check", "--json");
    expect(chk.code).toBe(1);
    expect(chk.json.issues).toEqual([
      expect.objectContaining({ type: "missing-identifier", file: "src/a.ts", line: 4 }),
    ]);

    // Once the shadowing parameter is renamed, generate wraps the helper site and check passes.
    fx.write("src/a.ts", outA.replace("identify?: (x: unknown) => void", "tag?: (x: unknown) => void"));
    const r2 = await fx.cli("generate", "--json");
    expect(r2.code).toBe(0);
    expect(r2.json.skipped).toEqual([]);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("shifts cross-file fresh-branch offsets across edits before and after a skipped site", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";
export function before() {
  throw new Error("before");
}
export function toError(err: unknown, identify?: (x: unknown) => void) {
  if (err instanceof Error) return err;
  return new Error("shadowed-helper");
}
export function after() {
  throw new Error("after");
}
`,
      "src/b.ts": `import { toError } from "./a";
export function run(err: unknown) {
  throw toError(err);
}
`,
    });

    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(1);
    expect(r.json.assigned.map((s: { message: string }) => s.message)).toEqual(["before", "after"]);
    expect(r.json.skipped).toEqual([
      expect.objectContaining({
        file: "src/a.ts",
        line: 7,
        reason: expect.stringContaining("shadowed"),
      }),
    ]);

    const outA = fx.read("src/a.ts");
    expect(outA).toMatch(new RegExp(`throw identify\\(new Error\\("before"\\), "${CODE}"\\);`));
    expect(outA).toContain('return new Error("shadowed-helper");');
    expect(outA).toMatch(new RegExp(`throw identify\\(new Error\\("after"\\), "${CODE}"\\);`));
  });

  it("inserts an import before a cross-file fresh-branch site and wraps a site after it without double-counting", async () => {
    fx = fixture({
      "src/a.ts": `export function toError(err: unknown) {
  if (err instanceof Error) return err;
  return new Error("helper-fresh");
}
export function after() {
  throw new Error("after");
}
`,
      "src/b.ts": `import { toError } from "./a";
export function run(err: unknown) {
  throw toError(err);
}
`,
    });

    const r = await fx.cli("generate", "--json");
    expect(r.code).toBe(0);
    expect(r.json.skipped).toEqual([]);
    expect(r.json.assigned.map((s: { message: string }) => s.message)).toEqual(["helper-fresh", "after"]);

    const outA = fx.read("src/a.ts");
    expect(outA).toContain('import { identify } from "@callsign/runtime";');
    expect(outA).toMatch(new RegExp(`return identify\\(new Error\\("helper-fresh"\\), "${CODE}"\\);`));
    expect(outA).toMatch(new RegExp(`throw identify\\(new Error\\("after"\\), "${CODE}"\\);`));
    expect((await fx.cli("check")).code).toBe(0);
  });
});

describe("generate excludes identify() code spans when updating shown codes", () => {
  it("recodes a duplicate failure mark and shown string without altering a same-function identify() call", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";
export function run(flag: boolean) {
  if (flag) {
    throw identify(new Error("original"), "APP-00000001");
  }
  return "ok";
}
`,
    });
    expect((await fx.cli("generate")).code).toBe(0);
    const original = /"(APP-[0-9A-F]{8})"/.exec(fx.read("src/a.ts"))![1]!;

    fx.write(
      "src/a.ts",
      `import { identify } from "@callsign/runtime";
export function run(flag: boolean) {
  if (flag) {
    throw identify(new Error("original"), "${original}");
  }
  // callsign:failure ${original} Fallback failure
  return \`Something went wrong (${original})\`;
}
`,
    );

    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(0);
    expect(r.json.skipped).toEqual([]);
    expect(r.json.duplicates).toEqual([]);
    expect(r.json.filesChanged).toEqual(["src/a.ts"]);
    expect(r.json.recoded).toHaveLength(1);

    const recoded = r.json.recoded[0].code as string;
    expect(recoded).not.toBe(original);
    const out = fx.read("src/a.ts");
    expect(out).toContain(`identify(new Error("original"), "${original}")`);
    expect(out).toContain(`// callsign:failure ${recoded} Fallback failure`);
    expect(out).toContain(`\`Something went wrong (${recoded})\``);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("ignores an identify() call inside a nested function instead of refusing the shown-code update", async () => {
    fx = fixture({
      "src/a.ts": `import { identify } from "@callsign/runtime";
export function run() {
  const fail = () => {
    throw identify(new Error("original"), "APP-00000001");
  };
  return fail;
}
`,
    });
    expect((await fx.cli("generate")).code).toBe(0);
    const original = /"(APP-[0-9A-F]{8})"/.exec(fx.read("src/a.ts"))![1]!;

    fx.write(
      "src/a.ts",
      `import { identify } from "@callsign/runtime";
export function run(flag: boolean) {
  const fail = () => {
    throw identify(new Error("original"), "${original}");
  };
  if (flag) return fail();
  // callsign:failure ${original} Fallback failure
  return "Error code: ${original}";
}
`,
    );

    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(0);
    expect(r.json.skipped).toEqual([]);
    expect(r.json.duplicates).toEqual([]);
    expect(r.json.recoded).toHaveLength(1);

    const recoded = r.json.recoded[0].code as string;
    expect(recoded).not.toBe(original);
    const out = fx.read("src/a.ts");
    expect(out).toContain(`identify(new Error("original"), "${original}")`);
    expect(out).toContain(`// callsign:failure ${recoded} Fallback failure`);
    expect(out).toContain(`"Error code: ${recoded}"`);
    expect((await fx.cli("check")).code).toBe(0);
  });
});
