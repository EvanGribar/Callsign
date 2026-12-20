import { describe, expect, it, vi } from "vitest";
import {
  attachIncidentId,
  createIncidentId,
  findErrorCode,
  findIncidentId,
  getErrorCode,
  getIncidentId,
  identify,
  isIdentified,
} from "../src/index.js";

describe("identify", () => {
  it("returns the same error object with type, message, stack and cause intact", () => {
    const cause = new Error("root");
    const original = new TypeError("Payment processing failed", { cause });
    const stack = original.stack;
    const result = identify(original, "APP-8F29C2A1");

    expect(result).toBe(original);
    expect(result).toBeInstanceOf(TypeError);
    expect(result.message).toBe("Payment processing failed");
    expect(result.stack).toBe(stack);
    expect(result.cause).toBe(cause);
    expect(getErrorCode(result)).toBe("APP-8F29C2A1");
  });

  it("does not add enumerable or serialized properties", () => {
    const err = identify(Object.assign(new Error("x"), { status: 500 }), "APP-00000001");
    expect(Object.keys(err)).toEqual(["status"]);
    expect(JSON.stringify(err)).toBe('{"status":500}');
  });

  it("keeps the first identifier when re-identified", () => {
    const err = identify(identify(new Error("x"), "APP-00000001"), "APP-00000002");
    expect(getErrorCode(err)).toBe("APP-00000001");
  });

  it("is a no-op for primitives and frozen objects", () => {
    expect(identify("boom", "APP-00000001")).toBe("boom");
    expect(identify(null, "APP-00000001")).toBe(null);
    // A factory that falls through returns undefined: identify() must pass it through untouched.
    expect(identify(undefined, "APP-00000001")).toBe(undefined);
    const frozen = Object.freeze(new Error("x"));
    expect(() => identify(frozen, "APP-00000001")).not.toThrow();
    expect(getErrorCode(frozen)).toBeUndefined();
  });

  it("works with throw", () => {
    const fn = () => {
      throw identify(new Error("fail"), "APP-0000000A");
    };
    try {
      fn();
      expect.unreachable();
    } catch (err) {
      expect(getErrorCode(err)).toBe("APP-0000000A");
      expect(isIdentified(err)).toBe(true);
    }
  });
});

describe("getErrorCode / findErrorCode", () => {
  it("never fabricates an identifier for unregistered errors", () => {
    expect(getErrorCode(new Error("x"))).toBeUndefined();
    expect(getErrorCode(undefined)).toBeUndefined();
    expect(isIdentified(new Error("x"))).toBe(false);
  });

  it("findErrorCode follows the cause chain", () => {
    const inner = identify(new Error("db"), "APP-11111111");
    const outer = new Error("wrapper", { cause: new Error("middle", { cause: inner }) });
    expect(getErrorCode(outer)).toBeUndefined();
    expect(findErrorCode(outer)).toBe("APP-11111111");
  });

  it("findErrorCode survives cycles", () => {
    const a: Error & { cause?: unknown } = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(findErrorCode(a)).toBeUndefined();
  });
});

describe("attachIncidentId / getIncidentId / findIncidentId", () => {
  const INCIDENT = "01M9HQN008CAYR3G26A1";
  const OTHER = "01M9HQN008CAYR3G26A2";
  const INCIDENT_KEY = Symbol.for("callsign.incident_id");

  it("attaches a non-enumerable symbol without modifying error properties or serialization", () => {
    const err = Object.assign(new Error("boom"), { status: 500 });
    expect(attachIncidentId(err, INCIDENT)).toBe(err);
    expect(getIncidentId(err)).toBe(INCIDENT);
    expect(findIncidentId(err)).toBe(INCIDENT);
    expect(Object.keys(err)).toEqual(["status"]);
    expect(JSON.stringify(err)).toBe('{"status":500}');
    expect((err as Record<symbol, unknown>)[INCIDENT_KEY]).toBe(INCIDENT);
  });

  it("keeps the first non-empty incidentId and ignores empty or non-string values", () => {
    const err = new Error("x");
    expect(attachIncidentId(err, "")).toBe(err);
    expect(attachIncidentId(err, 123 as unknown as string)).toBe(err);
    expect(getIncidentId(err)).toBeUndefined();
    attachIncidentId(err, INCIDENT);
    attachIncidentId(err, OTHER);
    expect(getIncidentId(err)).toBe(INCIDENT);
  });

  it("walks cause chains and AggregateError.errors safely", () => {
    const inner = attachIncidentId(new Error("db"), INCIDENT);
    const outer = new Error("wrapper", { cause: new Error("mid", { cause: inner }) });
    expect(getIncidentId(outer)).toBeUndefined();
    expect(findIncidentId(outer)).toBe(INCIDENT);

    const agg = new AggregateError([new Error("plain"), attachIncidentId(new Error("leaf"), OTHER)], "agg");
    expect(findIncidentId(agg)).toBe(OTHER);

    const a: Error & { cause?: unknown } = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(findIncidentId(a)).toBeUndefined();
  });

  it("falls back to valid CODE:INCIDENT digests and prefers symbol over digest", () => {
    const digestOnly = Object.assign(new Error("rsc"), { digest: `APP-8F29C2A1:${INCIDENT}` });
    expect(getIncidentId(digestOnly)).toBeUndefined();
    expect(findIncidentId(digestOnly)).toBe(INCIDENT);
    expect(findIncidentId(new Error("outer", { cause: digestOnly }))).toBe(INCIDENT);

    const both = Object.assign(attachIncidentId(new Error("x"), OTHER), { digest: `APP-8F29C2A1:${INCIDENT}` });
    expect(findIncidentId(both)).toBe(OTHER);

    const mismatched = Object.assign(identify(new Error("x"), "APP-11111111"), {
      digest: `APP-22222222:${INCIDENT}`,
    });
    expect(findIncidentId(mismatched)).toBeUndefined();

    expect(findIncidentId(Object.assign(new Error("x"), { digest: "2492184921" }))).toBeUndefined();
    expect(findIncidentId(Object.assign(new Error("x"), { digest: "APP-8F29C2A1" }))).toBeUndefined();
    expect(findIncidentId(Object.assign(new Error("x"), { digest: "APP-8F29C2A1:invalid" }))).toBeUndefined();
  });

  it("never throws on primitives, frozen/sealed objects, proxies, throwing getters, or inherited symbols", () => {
    for (const v of [null, undefined, "boom", 42, Symbol("s")]) {
      expect(attachIncidentId(v, INCIDENT)).toBe(v);
      expect(getIncidentId(v)).toBeUndefined();
      expect(findIncidentId(v)).toBeUndefined();
    }

    const frozen = Object.freeze(new Error("frozen"));
    expect(attachIncidentId(frozen, INCIDENT)).toBe(frozen);
    expect(getIncidentId(frozen)).toBeUndefined();

    const sealed = Object.seal(new Error("sealed"));
    expect(attachIncidentId(sealed, INCIDENT)).toBe(sealed);
    expect(getIncidentId(sealed)).toBeUndefined();

    const parent = attachIncidentId(new Error("parent"), INCIDENT);
    const child = Object.create(parent);
    expect(getIncidentId(child)).toBeUndefined();
    expect(findIncidentId(child)).toBeUndefined();

    let getterCalls = 0;
    const accessor = new Error("x");
    Object.defineProperty(accessor, INCIDENT_KEY, {
      get: () => {
        getterCalls++;
        return INCIDENT;
      },
    });
    expect(getIncidentId(accessor)).toBeUndefined();
    expect(getterCalls).toBe(0);

    const throwingDigest = new Error("bad", {
      cause: Object.assign(new Error("inner"), { digest: `APP-8F29C2A1:${INCIDENT}` }),
    });
    Object.defineProperty(throwingDigest, "digest", {
      get() {
        throw new Error("boom");
      },
    });
    expect(findIncidentId(throwingDigest)).toBe(INCIDENT);

    const hostile = new Proxy(new Error("x"), {
      getOwnPropertyDescriptor() {
        throw new Error("trap");
      },
      defineProperty() {
        throw new Error("trap");
      },
      get() {
        throw new Error("trap");
      },
    });
    expect(() => attachIncidentId(hostile, INCIDENT)).not.toThrow();
    expect(getIncidentId(hostile)).toBeUndefined();
    expect(findIncidentId(hostile)).toBeUndefined();

    const { proxy, revoke } = Proxy.revocable(new Error("x"), {});
    revoke();
    expect(() => attachIncidentId(proxy, INCIDENT)).not.toThrow();
    expect(getIncidentId(proxy)).toBeUndefined();
    expect(findIncidentId(proxy)).toBeUndefined();
  });
});

describe("createIncidentId", () => {
  it("produces 20-char Crockford base32 ids that sort by time", () => {
    const a = createIncidentId(1_700_000_000_000);
    const b = createIncidentId(1_700_000_000_001);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
    expect(createIncidentId()).not.toBe(createIncidentId());
  });

  it("stays unique and well-formed across many random-pool refills", () => {
    const ids = new Set<string>();
    for (let i = 0; i < 5000; i++) ids.add(createIncidentId(1_700_000_000_000));
    expect(ids.size).toBe(5000);
    for (const id of ids) expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
  });

  it("falls back to Math.random where crypto is unavailable", () => {
    vi.stubGlobal("crypto", undefined);
    try {
      expect(createIncidentId()).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("hardening against unusual objects", () => {
  const KEY = Symbol.for("callsign.code");

  it("does not report identifiers inherited through the prototype chain", () => {
    const parent = identify(new Error("parent"), "APP-AAAAAAAA");
    const child = Object.create(parent);
    expect(getErrorCode(child)).toBeUndefined();
    expect(findErrorCode(child)).toBeUndefined();
    // and child can get its own identifier
    identify(child, "APP-BBBBBBBB");
    expect(getErrorCode(child)).toBe("APP-BBBBBBBB");
    expect(getErrorCode(parent)).toBe("APP-AAAAAAAA");
  });

  it("ignores accessor properties and non-string values under the key", () => {
    let calls = 0;
    const accessor = new Error("x");
    Object.defineProperty(accessor, KEY, {
      get: () => {
        calls++;
        return "APP-CCCCCCCC";
      },
    });
    expect(getErrorCode(accessor)).toBeUndefined();
    expect(calls).toBe(0);

    const numeric = new Error("x");
    Object.defineProperty(numeric, KEY, { value: 42 });
    expect(getErrorCode(numeric)).toBeUndefined();
  });

  it("never throws on proxies with throwing traps or revoked proxies", () => {
    const hostile = new Proxy(new Error("x"), {
      getOwnPropertyDescriptor() {
        throw new Error("trap");
      },
      defineProperty() {
        throw new Error("trap");
      },
      get() {
        throw new Error("trap");
      },
    });
    expect(() => identify(hostile, "APP-00000001")).not.toThrow();
    expect(identify(hostile, "APP-00000001")).toBe(hostile);
    expect(getErrorCode(hostile)).toBeUndefined();
    expect(findErrorCode(hostile)).toBeUndefined();

    const { proxy, revoke } = Proxy.revocable(new Error("x"), {});
    revoke();
    expect(() => identify(proxy, "APP-00000001")).not.toThrow();
    expect(getErrorCode(proxy)).toBeUndefined();
    expect(findErrorCode(proxy)).toBeUndefined();
  });

  it("findErrorCode stops on a throwing cause getter", () => {
    const err = new Error("outer");
    Object.defineProperty(err, "cause", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => findErrorCode(err)).not.toThrow();
    expect(findErrorCode(err)).toBeUndefined();
  });

  it("handles sealed, non-extensible and null-prototype objects", () => {
    const sealed = Object.seal(new Error("x"));
    expect(identify(sealed, "APP-00000001")).toBe(sealed);
    expect(getErrorCode(sealed)).toBeUndefined();

    const bare = Object.create(null);
    identify(bare, "APP-00000002");
    expect(getErrorCode(bare)).toBe("APP-00000002");
  });

  it("works on functions and non-Error objects thrown as errors", () => {
    const fn = () => {};
    expect(getErrorCode(identify(fn, "APP-00000003"))).toBe("APP-00000003");
    expect(getErrorCode(identify({ message: "plain" }, "APP-00000004"))).toBe("APP-00000004");
  });

  it("ignores a non-string code argument", () => {
    const err = identify(new Error("x"), 123 as unknown as string);
    expect(getErrorCode(err)).toBeUndefined();
  });
});
