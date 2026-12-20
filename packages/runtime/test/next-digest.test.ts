import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { getErrorCode, getIncidentId, identify as identifyCore } from "../src/index.js";
import { exposeErrorCode, identify, isNextControlError, withExposedErrorCode } from "../src/next.js";
import { parseErrorDigest, readErrorReport } from "../src/next-client.js";

const CODE = "APP-8F29C2A1";
const DIGEST = new RegExp(`^${CODE}:[0-9A-HJKMNP-TV-Z]{20}$`);

describe("identify from @callsign/runtime/next: the digest", () => {
  it("gives the error its code and a CODE:INCIDENT digest, without changing anything else about it", () => {
    const cause = new Error("inner");
    const e = identify(new TypeError("boom", { cause }), CODE);
    expect(getErrorCode(e)).toBe(CODE);
    expect(e).toBeInstanceOf(TypeError);
    expect(e.message).toBe("boom");
    expect(e.cause).toBe(cause);
    expect((e as { digest?: string }).digest).toMatch(DIGEST);
    expect(getIncidentId(e)).toBe(parseErrorDigest((e as { digest?: string }).digest)!.incidentId);
  });

  it("is the same on every read, and different for every error", () => {
    const a = identify(new Error("x"), CODE);
    const b = identify(new Error("x"), CODE);
    const first = (a as { digest?: string }).digest;
    expect((a as { digest?: string }).digest).toBe(first);
    expect((a as { digest?: string }).digest).toBe(first);
    expect((b as { digest?: string }).digest).not.toBe(first);
    expect(parseErrorDigest(first)!.code).toBe(CODE);
  });

  it("is a plain string property like Next.js's own, shows in the error's printed form, and does not touch message or stack", () => {
    const e = identify(new Error("boom"), CODE);
    expect(Object.keys(e)).toEqual(["digest"]);
    expect(Object.getOwnPropertyDescriptor(e, "digest")).toMatchObject({
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(inspect(e)).toContain(`digest: '${(e as { digest?: string }).digest}'`);
    expect(String(e)).toBe("Error: boom");
    expect(String(e.stack)).not.toContain(CODE);
  });

  it("never reads or replaces an existing digest, data or getter, own or inherited", () => {
    const withData = Object.assign(new Error("x"), { digest: "NEXT_REDIRECT;replace;/a;307;" });
    expect((identify(withData, CODE) as { digest?: string }).digest).toBe("NEXT_REDIRECT;replace;/a;307;");
    expect(isNextControlError(withData)).toBe(true);

    let reads = 0;
    const withGetter = new Error("x");
    Object.defineProperty(withGetter, "digest", {
      get: () => {
        ++reads;
        return "theirs";
      },
      configurable: true,
    });
    const out = identify(withGetter, CODE);
    expect(reads).toBe(0); // not even read
    expect((out as { digest?: string }).digest).toBe("theirs");

    class Mine extends Error {
      get digest() {
        return "from-class";
      }
    }
    expect((identify(new Mine("x"), CODE) as { digest?: string }).digest).toBe("from-class");
  });

  it("an error that was already identified keeps its original code", () => {
    const e = identify(identifyCore(new Error("x"), "APP-11111111"), CODE);
    expect(getErrorCode(e)).toBe("APP-11111111");
    expect((e as { digest?: string }).digest).toMatch(/^APP-11111111:/);
  });

  it("never throws on frozen, sealed, non-extensible, primitive or exotic values", () => {
    const frozen = Object.freeze(new Error("x"));
    expect(identify(frozen, CODE)).toBe(frozen);
    expect(getErrorCode(frozen)).toBeUndefined();
    expect((frozen as { digest?: string }).digest).toBeUndefined();

    const sealed = Object.seal(new Error("x"));
    expect(() => identify(sealed, CODE)).not.toThrow();
    const noExt = Object.preventExtensions(new Error("x"));
    expect(() => identify(noExt, CODE)).not.toThrow();
    expect((noExt as { digest?: string }).digest).toBeUndefined();

    for (const v of ["text", 42, null, undefined, Symbol("s")]) expect(() => identify(v as never, CODE)).not.toThrow();

    const trap = new Proxy(new Error("x"), {
      has() {
        throw new Error("trap");
      },
      defineProperty() {
        throw new Error("trap");
      },
    });
    expect(() => identify(trap, CODE)).not.toThrow();
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(() => identify(proxy, CODE)).not.toThrow();
  });

  it("an error thrown across a function boundary keeps working with the wrapper for cause chains", async () => {
    const inner = identify(new Error("inner"), CODE);
    const outer = new Error("outer", { cause: inner });
    expect((outer as { digest?: string }).digest).toBeUndefined();
    await expect(
      withExposedErrorCode(async () => {
        throw outer;
      }),
    ).rejects.toBe(outer);
    expect((outer as { digest?: string }).digest).toMatch(DIGEST);
    expect(getIncidentId(outer)).toBe(getIncidentId(inner));
    expect(parseErrorDigest((outer as { digest?: string }).digest)!.incidentId).toBe(getIncidentId(inner));
    // The wrapper leaves an error that has a digest alone.
    expect(exposeErrorCode(inner)).toBe(inner);
  });
});

describe("readErrorReport", () => {
  it("reads code, incidentId, and deprecated reference alias from a server digest", () => {
    const e = Object.assign(new Error("Minified React error #441"), { digest: `${CODE}:01M9HQN008CAYR3G26A1` });
    expect(readErrorReport(e)).toEqual({
      code: CODE,
      incidentId: "01M9HQN008CAYR3G26A1",
      reference: "01M9HQN008CAYR3G26A1",
      digest: null,
    });
  });

  it("reads the code from the error itself when it was thrown in the browser", () => {
    expect(readErrorReport(identifyCore(new Error("x"), CODE))).toEqual({
      code: CODE,
      incidentId: null,
      reference: null,
      digest: null,
    });
  });

  it("never invents a code: a Next.js hash stays a digest and the code is null", () => {
    expect(readErrorReport(Object.assign(new Error("x"), { digest: "4064711912" }))).toEqual({
      code: null,
      incidentId: null,
      reference: null,
      digest: "4064711912",
    });
    expect(readErrorReport(new Error("x"))).toEqual({
      code: null,
      incidentId: null,
      reference: null,
      digest: null,
    });
  });

  it("does not report a code without the Callsign format, and rejects non-Crockford incident ids", () => {
    const bad = Object.assign(new Error("x"), { [Symbol.for("callsign.code")]: "not-a-code" });
    expect(readErrorReport(identifyCore(new Error("x"), "lower-case")).code).toBeNull();
    expect(readErrorReport(bad).code).toBeNull();
    // I, L, O and U are not Crockford base32
    for (const id of ["01M9HQN008CAYR3G26AI", "01M9HQN008CAYR3G26AL", "01M9HQN008CAYR3G26AO", "01M9HQN008CAYR3G26AU"]) {
      expect(parseErrorDigest(`${CODE}:${id}`)).toBeNull();
    }
  });

  it("treats malformed digests as plain digests", () => {
    for (const digest of [
      `${CODE}:short`,
      `lower-8f29c2a1:01M9HQN008CAYR3G26A1`,
      `${CODE}:01M9HQN008CAYR3G26A1:extra`,
      "",
    ]) {
      expect(readErrorReport(Object.assign(new Error("x"), { digest })).code).toBeNull();
    }
    expect(readErrorReport(Object.assign(new Error("x"), { digest: 123 }))).toEqual({
      code: null,
      incidentId: null,
      reference: null,
      digest: null,
    });
  });

  it("never throws, whatever it is given", () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error("trap");
        },
        getOwnPropertyDescriptor() {
          throw new Error("trap");
        },
      },
    );
    for (const v of [null, undefined, "x", 1, hostile, {}, []]) expect(() => readErrorReport(v)).not.toThrow();
    const throwing = Object.defineProperty(new Error("x"), "digest", {
      get() {
        throw new Error("getter");
      },
    });
    expect(readErrorReport(throwing)).toEqual({ code: null, incidentId: null, reference: null, digest: null });
  });

  it("follows the cause chain for the code, like findErrorCode", () => {
    const e = new Error("outer", { cause: identifyCore(new Error("inner"), CODE) });
    expect(readErrorReport(e).code).toBe(CODE);
  });
});

describe("only a canonical code goes into a digest", () => {
  const BAD = [
    "payment failed",
    "app-8f29c2a1",
    "APP-8F29C2A",
    "APP-8F29C2A1X",
    "APP_8F29C2A1",
    "",
    "A-8F29C2A1",
    "TOOLONGNAMESPACE-8F29C2A1",
    "APP-8F29C2A1\nX",
    "<script>-8F29C2A1",
  ];

  it("identify from the Next.js entry keeps the code but sets no digest for anything else", () => {
    for (const code of BAD) {
      const e = identify(new Error("x"), code);
      expect((e as { digest?: string }).digest).toBeUndefined();
      expect(Object.keys(e)).toEqual([]);
    }
  });

  it("the core identify behaves exactly as before for any string", () => {
    for (const code of ["payment failed", CODE]) {
      const e = identifyCore(new Error("x"), code);
      expect(getErrorCode(e)).toBe(code);
      expect((e as { digest?: string }).digest).toBeUndefined();
    }
  });

  it("exposeErrorCode sets no digest for a non-canonical code either", async () => {
    for (const code of BAD) {
      const e = exposeErrorCode(identifyCore(new Error("x"), code));
      expect((e as { digest?: string }).digest).toBeUndefined();
    }
    expect((exposeErrorCode(identifyCore(new Error("x"), CODE)) as { digest?: string }).digest).toMatch(DIGEST);
  });
});

describe("readErrorReport: the code and the incidentId must belong together", () => {
  it("an error whose own code differs from the digest's code gets no incidentId, reference, or digest", () => {
    const e = Object.assign(identifyCore(new Error("x"), "APP-11111111"), { digest: `${CODE}:01M9HQN008CAYR3G26A1` });
    expect(readErrorReport(e)).toEqual({ code: "APP-11111111", incidentId: null, reference: null, digest: null });
  });

  it("the same code in both pairs the incidentId and reference alias with it", () => {
    const e = Object.assign(identifyCore(new Error("x"), CODE), { digest: `${CODE}:01M9HQN008CAYR3G26A1` });
    expect(readErrorReport(e)).toEqual({
      code: CODE,
      incidentId: "01M9HQN008CAYR3G26A1",
      reference: "01M9HQN008CAYR3G26A1",
      digest: null,
    });
  });

  it("returns an arbitrary digest as is, and says nothing about it being safe to show", () => {
    const hostile = "<img src=x onerror=alert(1)>";
    expect(readErrorReport(Object.assign(new Error("x"), { digest: hostile }))).toEqual({
      code: null,
      incidentId: null,
      reference: null,
      digest: hostile,
    });
  });
});
