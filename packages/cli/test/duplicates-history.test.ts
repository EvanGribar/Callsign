import { afterEach, describe, expect, it } from "vitest";
import { codesIn, fixture, type Fixture } from "./helpers.js";

let fx: Fixture;
afterEach(() => fx?.cleanup());

const PAY = `export function pay(amount: number) {
  if (amount <= 0) throw new Error("Payment failed");
  return amount;
}
`;

async function setup(): Promise<string> {
  fx = fixture({ "src/pay.ts": PAY });
  await fx.cli("generate");
  const [code] = codesIn(fx.read("src/pay.ts"));
  return code!;
}

function copyInto(code: string, fn: string, message = "Payment failed", quote = `"`): string {
  return `import { identify } from "@callsign/runtime";\nexport function ${fn}() {\n  throw identify(new Error("${message}"), ${quote}${code}${quote});\n}\n`;
}

describe("generate --fix-duplicates", () => {
  it("keeps the code on the registered original and gives the copy a new one", async () => {
    const code = await setup();
    const original = fx.read("src/pay.ts");
    // "src/a-copy.ts" sorts before "src/pay.ts", so a naive first-wins rule would pick the copy.
    fx.write("src/a-copy.ts", copyInto(code, "refund"));

    const plain = await fx.cli("generate", "--json");
    expect(plain.code).toBe(1);
    expect(plain.json.duplicates).toHaveLength(1);
    const d = plain.json.duplicates[0];
    expect(d.fixable).toBe(true);
    expect(d.original).toMatchObject({ file: "src/pay.ts", symbol: "pay" });
    expect(d.copies).toEqual([expect.objectContaining({ file: "src/a-copy.ts", symbol: "refund" })]);
    // A duplicate never rewrites the original's registry entry.
    const reg = JSON.parse(fx.read(".callsign/errors.json"));
    expect(reg.errors[code]).toMatchObject({ file: "src/pay.ts", symbol: "pay", status: "active" });

    const dry = await fx.cli("generate", "--fix-duplicates", "--dry-run", "--json");
    expect(dry.code).toBe(0);
    expect(dry.json.recoded).toHaveLength(1);
    expect(codesIn(fx.read("src/a-copy.ts"))).toEqual([code]);

    const fixed = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(fixed.code).toBe(0);
    expect(fixed.json.duplicates).toEqual([]);
    const [newCode] = codesIn(fx.read("src/a-copy.ts"));
    expect(newCode).not.toBe(code);
    expect(fixed.json.recoded).toEqual([expect.objectContaining({ from: code, code: newCode, file: "src/a-copy.ts" })]);
    expect(fx.read("src/pay.ts")).toBe(original);

    const after = JSON.parse(fx.read(".callsign/errors.json"));
    expect(after.errors[code]).toMatchObject({ file: "src/pay.ts", symbol: "pay" });
    expect(after.errors[newCode!]).toMatchObject({ file: "src/a-copy.ts", symbol: "refund", status: "active" });
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("keeps the original quote style and only changes the code", async () => {
    const code = await setup();
    fx.write("src/copy.ts", copyInto(code, "refund", "Payment failed", "'"));
    await fx.cli("generate", "--fix-duplicates");
    const out = fx.read("src/copy.ts");
    const [newCode] = [...out.matchAll(/'(APP-[0-9A-F]{8})'/g)].map((m) => m[1]);
    expect(newCode).toBeDefined();
    expect(out).toBe(copyInto(newCode!, "refund", "Payment failed", "'"));
  });

  it("fixes copies while also identifying new errors in the same file", async () => {
    const code = await setup();
    fx.write("src/copy.ts", copyInto(code, "refund") + `export function other() { throw new TypeError("other"); }\n`);
    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(0);
    expect(r.json.assigned).toHaveLength(1);
    expect(r.json.recoded).toHaveLength(1);
    expect(new Set(codesIn(fx.read("src/copy.ts"))).size).toBe(2);
    expect(codesIn(fx.read("src/copy.ts"))).not.toContain(code);
    expect((await fx.cli("check")).code).toBe(0);
  });

  it("reports ambiguity instead of guessing when copies are indistinguishable", async () => {
    const code = await setup();
    // Same file, same function, same error: the registry cannot tell them apart.
    const twice = fx
      .read("src/pay.ts")
      .replace(
        "return amount;",
        `if (amount > 1e6) throw identify(new Error("Payment failed"), "${code}");\n  return amount;`,
      );
    fx.write("src/pay.ts", twice);
    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(1);
    expect(r.json.recoded).toEqual([]);
    expect(r.json.duplicates[0]).toMatchObject({ code, fixable: false, original: null });
    expect(r.json.duplicates[0].reason).toContain("cannot tell");
    expect(fx.read("src/pay.ts")).toBe(twice);
  });

  it("reports ambiguity when the registered original has moved", async () => {
    const code = await setup();
    fx.move("src/pay.ts", "src/billing.ts");
    fx.write("src/copy.ts", copyInto(code, "refund"));
    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(1);
    expect(r.json.duplicates[0]).toMatchObject({ fixable: false, original: null });
    expect(r.json.duplicates[0].reason).toContain("may have moved");
    expect(codesIn(fx.read("src/copy.ts"))).toEqual([code]);
  });

  it("reports ambiguity when the duplicated code was never registered", async () => {
    fx = fixture({
      "src/a.ts": copyInto("APP-11111111", "a"),
      "src/b.ts": copyInto("APP-11111111", "b"),
    });
    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(1);
    expect(r.json.duplicates[0].reason).toContain("not in the registry");
  });

  it("explains duplicates in human output", async () => {
    const code = await setup();
    fx.write("src/copy.ts", copyInto(code, "refund"));
    const r = await fx.cli("generate");
    expect(r.out).toContain("[original]");
    expect(r.out).toContain("[copy]");
    expect(r.out).toContain("--fix-duplicates");
    const c = await fx.cli("check");
    expect(c.out).toContain("--fix-duplicates");
  });

  it("does not record an unregistered duplicate across consecutive generate --fix-duplicates runs", async () => {
    const aSrc = copyInto("APP-11111111", "a");
    const bSrc = copyInto("APP-11111111", "b");
    fx = fixture({
      "src/a.ts": aSrc,
      "src/b.ts": bSrc,
    });

    const first = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(first.code).toBe(1);
    expect(first.json.recoded).toEqual([]);
    expect(first.json.duplicates[0]).toMatchObject({ code: "APP-11111111", fixable: false, original: null });
    expect(first.json.duplicates[0].reason).toContain("not in the registry");
    expect(JSON.parse(fx.read(".callsign/errors.json")).errors["APP-11111111"]).toBeUndefined();

    const second = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(second.code).toBe(1);
    expect(second.json.recoded).toEqual([]);
    expect(second.json.duplicates[0]).toMatchObject({ code: "APP-11111111", fixable: false, original: null });
    expect(second.json.duplicates[0].reason).toContain("not in the registry");
    expect(fx.read("src/a.ts")).toBe(aSrc);
    expect(fx.read("src/b.ts")).toBe(bSrc);
    expect(JSON.parse(fx.read(".callsign/errors.json")).errors["APP-11111111"]).toBeUndefined();

    const check = await fx.cli("check", "--json");
    expect(check.code).toBe(1);
    const types = check.json.issues.map((i: { type: string }) => i.type);
    expect(types.filter((t: string) => t === "duplicate-identifier")).toHaveLength(2);
    expect(types).not.toContain("registry-out-of-date");
  });

  it("clears fixable and stops suggesting --fix-duplicates when a copy cannot be rewritten", async () => {
    const code = await setup();
    const escaped = `${code.slice(0, -1)}\\x${code.charCodeAt(code.length - 1).toString(16)}`;
    fx.write("src/copy.ts", copyInto(escaped, "refund"));

    const r = await fx.cli("generate", "--fix-duplicates", "--json");
    expect(r.code).toBe(1);
    expect(r.json.recoded).toEqual([]);
    expect(r.json.duplicates).toHaveLength(1);
    expect(r.json.duplicates[0]).toMatchObject({
      code,
      fixable: false,
      original: expect.objectContaining({ file: "src/pay.ts", symbol: "pay" }),
    });
    expect(r.json.duplicates[0].reason).toMatch(/Could not rewrite a copy:.*plain string literal/);

    const human = await fx.cli("generate", "--fix-duplicates");
    expect(human.code).toBe(1);
    expect(human.out).toContain("Fix by hand:");
    expect(human.out).toContain("identify()");
    expect(human.out).not.toContain("--fix-duplicates");
  });

  it("omits --fix-reused when a reused retired code cannot be rewritten", async () => {
    const code = await setup();
    fx.remove("src/pay.ts");
    await fx.cli("generate");

    const escaped = `${code.slice(0, -1)}\\x${code.charCodeAt(code.length - 1).toString(16)}`;
    fx.write("src/reused.ts", copyInto(escaped, "refund", "Different error"));

    const plain = await fx.cli("generate");
    expect(plain.code).toBe(1);
    expect(plain.out).toContain("callsign generate --fix-reused");

    const failed = await fx.cli("generate", "--fix-reused");
    expect(failed.code).toBe(1);
    expect(failed.out).toContain("Could not rewrite it:");
    expect(failed.out).toContain("plain string literal");
    expect(failed.out).toContain("by hand");
    expect(failed.out).not.toContain("--fix-reused");
  });

  it("tailors manual fix instructions for // callsign:failure comments and check hints", async () => {
    fx = fixture({
      "src/a.ts": `export function a() {\n  // callsign:failure APP-11111111 Sync failed\n  return null;\n}\n`,
      "src/b.ts": `export function b() {\n  // callsign:failure APP-11111111 Sync failed\n  return null;\n}\n`,
    });
    const commentOnly = await fx.cli("generate");
    expect(commentOnly.code).toBe(1);
    expect(commentOnly.out).toContain("Fix by hand:");
    expect(commentOnly.out).toContain("callsign:failure");
    expect(commentOnly.out).not.toContain("identify()");

    fx.write("src/a.ts", copyInto("APP-11111111", "a"));
    const mixed = await fx.cli("generate");
    expect(mixed.code).toBe(1);
    expect(mixed.out).toContain("Fix by hand:");
    expect(mixed.out).toContain("identify()");
    expect(mixed.out).toContain("callsign:failure");

    const dupCheck = await fx.cli("check", "--json");
    const dupIssue = dupCheck.json.issues.find((i: { type: string }) => i.type === "duplicate-identifier");
    expect(dupIssue.fix.instructions).toContain("identify()");
    expect(dupIssue.fix.instructions).toContain("callsign:failure");

    fx.write(
      "src/c.ts",
      `export function c() {\n  // callsign:failure OTHER-11111111 Wrong namespace\n  return null;\n}\n`,
    );
    const invalidCheck = await fx.cli("check", "--json");
    const invalidIssue = invalidCheck.json.issues.find((i: { type: string }) => i.type === "invalid-identifier");
    expect(invalidIssue.fix.instructions).toContain("identify()");
    expect(invalidIssue.fix.instructions).toContain("callsign:failure");

    fx.cleanup();
    const code = await setup();
    fx.remove("src/pay.ts");
    await fx.cli("generate");
    fx.write("src/z.ts", `export function z() {\n  // callsign:failure ${code} Something else\n  return null;\n}\n`);
    const reusedCheck = await fx.cli("check", "--json");
    const reusedIssue = reusedCheck.json.issues.find((i: { type: string }) => i.type === "retired-code-reused");
    expect(reusedIssue.fix.instructions).toContain("identify()");
    expect(reusedIssue.fix.instructions).toContain("callsign:failure");
  });
});

describe("inspect --manifest", () => {
  async function release(version: string): Promise<string> {
    const code = await setup();
    const r = await fx.cli("manifest", "--release", version, "--out", `callsign-manifest-${version}.json`);
    expect(r.code).toBe(0);
    return code;
  }

  it("maps a code to its location in an older release and shows where it is now", async () => {
    const code = await release("1.0.0");
    // Move on: the error moves down and into another file.
    fx.write("src/billing.ts", `// header\n\n\n` + fx.read("src/pay.ts").replace("function pay", "function charge"));
    fx.remove("src/pay.ts");
    await fx.cli("generate");

    const r = await fx.cli("inspect", code.toLowerCase(), "--manifest", "1.0.0", "--json");
    expect(r.code).toBe(0);
    expect(r.json.manifest).toMatchObject({ path: "callsign-manifest-1.0.0.json", release: "1.0.0" });
    expect(r.json.released).toEqual({
      file: "src/pay.ts",
      line: 4,
      symbol: "pay",
      kind: "Error",
      message: "Payment failed",
    });
    expect(r.json.current).toMatchObject({
      status: "active",
      source: { file: "src/billing.ts", line: 7, symbol: "charge" },
    });

    const human = await fx.cli("inspect", code, "--manifest", "v1.0.0");
    expect(human.code).toBe(0);
    expect(human.out).toContain("In release 1.0.0");
    expect(human.out).toContain("src/pay.ts:4");
    expect(human.out).toContain("src/billing.ts:7");
  });

  it("works for codes retired since the release, and accepts a file path", async () => {
    const code = await release("2.0.0");
    fx.move("callsign-manifest-2.0.0.json", "releases/m.json");
    fx.write("src/pay.ts", "export const gone = 1;\n");
    await fx.cli("generate");

    const r = await fx.cli("inspect", code, "--manifest", "releases/m.json", "--json");
    expect(r.code).toBe(0);
    expect(r.json.released.file).toBe("src/pay.ts");
    expect(r.json.current.status).toBe("retired");
    expect((await fx.cli("inspect", code, "--manifest", "releases/m.json")).out).toContain("Retired");
  });

  it("finds manifests under .callsign/manifests", async () => {
    const code = await setup();
    await fx.cli("manifest", "--release", "3.1.0", "--out", ".callsign/manifests/3.1.0.json");
    const r = await fx.cli("inspect", code, "--manifest", "3.1.0", "--json");
    expect(r.code).toBe(0);
    expect(r.json.manifest.path).toBe(".callsign/manifests/3.1.0.json");
  });

  it("fails clearly when the code is not in that release", async () => {
    await release("1.0.0");
    const r = await fx.cli("inspect", "APP-00000000", "--manifest", "1.0.0", "--json");
    expect(r.code).toBe(1);
    expect(r.json.error.type).toBe("not-in-manifest");
  });

  it("fails with exit 2 when the manifest cannot be found or read", async () => {
    const code = await setup();
    const missing = await fx.cli("inspect", code, "--manifest", "9.9.9", "--json");
    expect(missing.code).toBe(2);
    expect(missing.json.error.type).toBe("manifest-not-found");
    expect(missing.json.error.details[0]).toContain("callsign-manifest-9.9.9.json");

    fx.write("bad.json", `{"schemaVersion": 1}`);
    const bad = await fx.cli("inspect", code, "--manifest", "bad.json", "--json");
    expect(bad.code).toBe(2);
    expect(bad.json.error.type).toBe("manifest-invalid");
  });
});
