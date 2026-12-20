import { describe, expect, it, vi } from "vitest";
import { identify } from "../src/index.js";
import { PROBLEM_CONTENT_TYPE, problemResponse, toProblemDetails } from "../src/http.js";
import {
  createOnRequestError,
  exposeErrorCode,
  isNextControlError,
  parseErrorDigest,
  withExposedErrorCode,
  withCallsign,
} from "../src/next.js";

const INCIDENT = /^[0-9A-HJKMNP-TV-Z]{20}$/;

describe("toProblemDetails (RFC 9457)", () => {
  it("replaces conflicting headers regardless of casing and keeps custom headers", () => {
    const response = problemResponse(toProblemDetails(null), {
      headers: { "Content-Type": "text/plain", "Cache-Control": "public", "Retry-After": "30" },
    });
    expect(response.headers.get("content-type")).toBe(PROBLEM_CONTENT_TYPE);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("retry-after")).toBe("30");
  });

  it("defaults to a generic 500 with code and incident id, without leaking the message", () => {
    const p = toProblemDetails(identify(new Error("db password=hunter2"), "APP-8F29C2A1"));
    expect(p).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
      code: "APP-8F29C2A1",
      incidentId: expect.stringMatching(INCIDENT),
    });
    expect(JSON.stringify(p)).not.toContain("hunter2");
  });

  it("omits code for unregistered errors instead of inventing one", () => {
    const p = toProblemDetails(new Error("x"), { incidentId: false });
    expect(p).toEqual({ type: "about:blank", title: "Internal Server Error", status: 500 });
  });

  it("supports status, type, title, detail and extensions; extensions cannot override core fields", () => {
    const p = toProblemDetails(identify(new Error("x"), "APP-00000001"), {
      status: 409,
      type: "https://example.com/problems/conflict",
      detail: "Order already paid",
      incidentId: "01ABCDEFGHJKMNPQRSTV",
      extensions: { status: 200, code: "FAKE", retryable: false },
    });
    expect(p).toEqual({
      type: "https://example.com/problems/conflict",
      title: "Conflict",
      status: 409,
      detail: "Order already paid",
      code: "APP-00000001",
      incidentId: "01ABCDEFGHJKMNPQRSTV",
      retryable: false,
    });
  });

  it("clamps invalid statuses to 500", () => {
    expect(toProblemDetails(null, { status: 200 }).status).toBe(500);
    expect(toProblemDetails(null, { status: 99.5 }).status).toBe(500);
  });

  it("problemResponse validates problem.status and clamps invalid values to 500", () => {
    for (const bad of [0, 99, 200, 204, 304, 399, 600, 999, 404.5, NaN, Infinity, -Infinity, undefined]) {
      const res = problemResponse({ type: "about:blank", title: "Error", status: bad as number });
      expect(res.status).toBe(500);
    }
    expect(problemResponse({ type: "about:blank", title: "Not Found", status: 404 }).status).toBe(404);
    expect(problemResponse({ type: "about:blank", title: "Service Unavailable", status: 503 }).status).toBe(503);
  });
});

describe("withCallsign (route handlers)", () => {
  it("contains async logger failures in routes and instrumentation", async () => {
    const log = vi.fn(async () => {
      throw new Error("async logger failed");
    });
    createOnRequestError(log)(new Error(), undefined, undefined);
    const handler = withCallsign(
      () => {
        throw new Error();
      },
      { onError: log },
    );
    expect((await handler()).status).toBe(500);
    expect(log).toHaveBeenCalledTimes(2);
  });

  const request = new Request("https://app.test/api/checkout?x=1", { method: "POST" });

  it("passes successful responses through untouched", async () => {
    const ok = new Response("fine");
    const handler = withCallsign(async () => ok);
    expect(await handler(request)).toBe(ok);
  });

  it("turns thrown registered errors into problem+json responses", async () => {
    const onError = vi.fn();
    const handler = withCallsign(
      async (_req: Request) => {
        throw identify(new Error("Payment processing failed"), "APP-8F29C2A1");
      },
      { onError },
    );
    const res = await handler(request);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe(PROBLEM_CONTENT_TYPE);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body).toEqual({
      type: "about:blank",
      title: "Internal Server Error",
      status: 500,
      instance: "/api/checkout",
      code: "APP-8F29C2A1",
      incidentId: expect.stringMatching(INCIDENT),
    });
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![1]).toEqual({ code: "APP-8F29C2A1", incidentId: body.incidentId, request });
  });

  it("finds identifiers through wrapped causes", async () => {
    const handler = withCallsign(
      async () => {
        throw new Error("wrapper", { cause: identify(new Error("inner"), "APP-11111111") });
      },
      { onError: () => {} },
    );
    expect((await (await handler(request)).json()).code).toBe("APP-11111111");
  });

  it("re-throws Next.js control errors (redirect, notFound)", async () => {
    for (const digest of ["NEXT_REDIRECT;replace;/login;307;", "NEXT_HTTP_ERROR_FALLBACK;404"]) {
      const control = Object.assign(new Error(digest), { digest });
      const handler = withCallsign(async () => {
        throw control;
      });
      await expect(handler(request)).rejects.toBe(control);
    }
  });

  it("uses a custom rethrow (e.g. next/navigation unstable_rethrow)", async () => {
    const special = new Error("special");
    const handler = withCallsign(
      async () => {
        throw special;
      },
      {
        rethrow: (e) => {
          if (e === special) throw e;
        },
      },
    );
    await expect(handler(request)).rejects.toBe(special);
  });

  it("maps errors to statuses with the problem option and survives a throwing logger", async () => {
    class NotFound extends Error {}
    const handler = withCallsign(
      async () => {
        throw identify(new NotFound("missing"), "APP-22222222");
      },
      {
        onError: () => {
          throw new Error("logger down");
        },
        problem: (e) => (e instanceof NotFound ? { status: 404, detail: "Order not found" } : {}),
      },
    );
    const res = await handler(request);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ title: "Not Found", detail: "Order not found", code: "APP-22222222" });
  });

  it("does not require a Request argument", async () => {
    const handler = withCallsign(
      async () => {
        throw new Error("x");
      },
      { onError: () => {} },
    );
    const body = await (await handler()).json();
    expect(body.instance).toBeUndefined();
    expect(body.code).toBeUndefined();
  });

  it("reuses an existing incident ID from error.digest when the digest matches", async () => {
    const existingIncident = "01M9HQN008CAYR3G26A1";
    const onError = vi.fn();
    const err = Object.assign(identify(new Error("boom"), "APP-8F29C2A1"), {
      digest: `APP-8F29C2A1:${existingIncident}`,
    });
    const handler = withCallsign(
      async () => {
        throw err;
      },
      { onError },
    );
    const res = await handler(request);
    const body = await res.json();
    expect(body.incidentId).toBe(existingIncident);
    expect(onError).toHaveBeenCalledOnce();
    expect(onError.mock.calls[0]![1].incidentId).toBe(existingIncident);
  });

  it("reuses the digest incident ID when the error has no own Callsign code", async () => {
    const existingIncident = "01M9HQN008CAYR3G26A1";
    const onError = vi.fn();
    const err = Object.assign(new Error("boom"), { digest: `APP-8F29C2A1:${existingIncident}` });
    const handler = withCallsign(
      async () => {
        throw err;
      },
      { onError },
    );
    const body = await (await handler(request)).json();
    expect(body.incidentId).toBe(existingIncident);
    expect(onError.mock.calls[0]![1].incidentId).toBe(existingIncident);
  });

  it("generates a new incident ID when digest code mismatches, is opaque, or omits the incident ID", async () => {
    const existingIncident = "01M9HQN008CAYR3G26A1";
    const cases = [
      Object.assign(identify(new Error("mismatch"), "APP-11111111"), { digest: `APP-22222222:${existingIncident}` }),
      Object.assign(identify(new Error("opaque"), "APP-11111111"), { digest: "4064711912" }),
      Object.assign(identify(new Error("no-id"), "APP-11111111"), { digest: "APP-11111111" }),
    ];
    for (const err of cases) {
      const onError = vi.fn();
      const handler = withCallsign(
        async () => {
          throw err;
        },
        { onError },
      );
      const body = await (await handler(request)).json();
      expect(body.incidentId).toMatch(INCIDENT);
      expect(body.incidentId).not.toBe(existingIncident);
      expect(onError.mock.calls[0]![1].incidentId).toBe(body.incidentId);
    }
  });
});

describe("error boundary helpers", () => {
  it("exposeErrorCode sets a parseable digest on registered errors only", () => {
    const err = exposeErrorCode(identify(new Error("x"), "APP-8F29C2A1"));
    const parsed = parseErrorDigest((err as { digest?: string }).digest);
    expect(parsed).toEqual({ code: "APP-8F29C2A1", incidentId: expect.stringMatching(INCIDENT) });

    const plain = exposeErrorCode(new Error("x"));
    expect((plain as { digest?: string }).digest).toBeUndefined();
  });

  it("does not overwrite existing digests or touch control errors", () => {
    const existing = Object.assign(identify(new Error("x"), "APP-00000001"), { digest: "123" });
    expect((exposeErrorCode(existing) as { digest: string }).digest).toBe("123");
    expect(isNextControlError(Object.assign(new Error(), { digest: "NEXT_REDIRECT;push;/;303;" }))).toBe(true);
    expect(isNextControlError(new Error("x", { cause: { digest: "DYNAMIC_SERVER_USAGE" } }))).toBe(true);
    expect(isNextControlError(new Error("x"))).toBe(false);
  });

  it("recognizes the Next.js 16 control digests", () => {
    for (const d of ["CLIENT_HOOK_DYNAMIC", "INSTANT_VALIDATION_ERROR"]) {
      expect(isNextControlError(Object.assign(new Error(), { digest: d }))).toBe(true);
    }
  });

  it("follows a cause defined on the prototype and stops on multi-node cycles", () => {
    class Wrapper extends Error {
      get cause(): unknown {
        return { digest: "NEXT_NOT_FOUND" };
      }
    }
    expect(isNextControlError(new Wrapper("w"))).toBe(true);
    const a: Error & { cause?: unknown } = new Error("a");
    const b: Error & { cause?: unknown } = new Error("b");
    a.cause = b;
    b.cause = a;
    expect(isNextControlError(a)).toBe(false);
    // a control error at the end of a chain that is longer than two nodes is still found
    const tail = Object.assign(new Error("t"), { digest: "NEXT_REDIRECT;push;/;303;" });
    expect(isNextControlError(new Error("1", { cause: new Error("2", { cause: tail }) }))).toBe(true);
  });

  it("exposeErrorCode never reads or replaces an existing digest accessor", () => {
    let reads = 0;
    const err = identify(new Error("x"), "APP-8F29C2A1");
    Object.defineProperty(err, "digest", {
      get: () => {
        reads++;
        return undefined;
      },
      configurable: true,
    });
    isNextControlError(err); // the one read control-error detection needs
    const before = reads;
    exposeErrorCode(err);
    expect(reads).toBe(before + 1); // only that detection read again; exposeErrorCode itself reads nothing more
    expect(Object.getOwnPropertyDescriptor(err, "digest")!.get).toBeTypeOf("function");
    const numeric = identify(new Error("y"), "APP-8F29C2A1");
    Object.defineProperty(numeric, "digest", { value: 7, configurable: true });
    exposeErrorCode(numeric);
    expect((numeric as { digest?: unknown }).digest).toBe(7);
  });

  it("withExposedErrorCode rethrows the same error with the digest", async () => {
    const err = identify(new Error("x"), "APP-33333333");
    await expect(
      withExposedErrorCode(() => {
        throw err;
      }),
    ).rejects.toBe(err);
    expect(parseErrorDigest((err as { digest?: string }).digest)?.code).toBe("APP-33333333");
    expect(await withExposedErrorCode(() => 5)).toBe(5);
  });

  it("parseErrorDigest rejects other digests", () => {
    expect(parseErrorDigest("2348923")).toBeNull();
    expect(parseErrorDigest(undefined)).toBeNull();
    expect(parseErrorDigest("APP-8F29C2A1")).toEqual({ code: "APP-8F29C2A1", incidentId: null });
  });

  it("createOnRequestError logs code with digest and skips control errors", () => {
    const log = vi.fn();
    const hook = createOnRequestError(log);
    const err = Object.assign(identify(new Error("x"), "APP-44444444"), { digest: "999" });
    hook(err, { path: "/checkout", method: "GET" }, { routeType: "render" });
    expect(log).toHaveBeenCalledWith({
      code: "APP-44444444",
      digest: "999",
      path: "/checkout",
      method: "GET",
      routeType: "render",
      error: err,
    });
    hook(Object.assign(new Error(), { digest: "NEXT_REDIRECT;x" }), undefined, undefined);
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe("adapter robustness against unusual thrown values", () => {
  const request = new Request("https://app.test/api/x");

  function revoked() {
    const { proxy, revoke } = Proxy.revocable(new Error("x"), {});
    revoke();
    return proxy;
  }

  it("isNextControlError never throws", () => {
    const hostile = new Proxy(new Error("x"), {
      get() {
        throw new Error("trap");
      },
      getPrototypeOf() {
        throw new Error("trap");
      },
      getOwnPropertyDescriptor() {
        throw new Error("trap");
      },
      has() {
        throw new Error("trap");
      },
    });
    const throwingCause = new Error("x");
    Object.defineProperty(throwingCause, "cause", {
      get() {
        throw new Error("boom");
      },
    });
    const selfCause: Error & { cause?: unknown } = new Error("x");
    selfCause.cause = selfCause;
    for (const value of [
      revoked(),
      hostile,
      throwingCause,
      selfCause,
      undefined,
      null,
      42,
      "NEXT_REDIRECT",
      Symbol("x"),
      () => {},
    ]) {
      expect(() => isNextControlError(value)).not.toThrow();
      expect(isNextControlError(value)).toBe(false);
    }
    // a control error nested under a revoked-proxy-free cause chain is still found
    const nested = new Error("outer", { cause: Object.assign(new Error(), { digest: "NEXT_NOT_FOUND" }) });
    expect(isNextControlError(nested)).toBe(true);
  });

  it("withCallsign returns a problem response for revoked proxies and primitives", async () => {
    for (const thrown of [revoked(), "string", 0, null, undefined, Symbol("s")]) {
      const handler = withCallsign(
        async () => {
          throw thrown;
        },
        { onError: () => {} },
      );
      const res = await handler(request);
      expect(res.status).toBe(500);
      expect((await res.json()).code).toBeUndefined();
    }
  });

  it("withCallsign tolerates a revoked proxy as the request argument and a throwing problem mapper", async () => {
    const handler = withCallsign(
      async (_req: unknown) => {
        throw identify(new Error("x"), "APP-55555555");
      },
      {
        onError: () => {},
        problem: () => {
          throw new Error("mapper broke");
        },
      },
    );
    const res = await handler(revoked());
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "APP-55555555" });
  });

  it("exposeErrorCode and createOnRequestError never throw on revoked proxies", () => {
    const value = revoked();
    expect(() => exposeErrorCode(value)).not.toThrow();
    const hook = createOnRequestError(() => {});
    expect(() => hook(value, revoked() as never, revoked() as never)).not.toThrow();
  });
});
