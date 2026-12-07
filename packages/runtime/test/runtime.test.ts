import { describe, expect, it } from "vitest";
import { createIncidentId, findErrorCode, getErrorCode, identify, isIdentified } from "../src/index.js";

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

describe("createIncidentId", () => {
  it("produces 20-char Crockford base32 ids that sort by time", () => {
    const a = createIncidentId(1_700_000_000_000);
    const b = createIncidentId(1_700_000_000_001);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{20}$/);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
    expect(createIncidentId()).not.toBe(createIncidentId());
  });
});
