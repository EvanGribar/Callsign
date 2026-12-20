import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { attachIncidentId, identify } from "../src/index.js";
import {
  CODE_ATTRIBUTE,
  INCIDENT_ID_ATTRIBUTE,
  callsignSpanProcessor,
  captureFailure,
  errorAttributes,
  pinoLogFormatter,
  recordSpanError,
  sentryIntegration,
  type SpanLike,
} from "../src/observability.js";

const INCIDENT = "01J00000000000000000";
const registered = () => identify(new Error("card declined"), "APP-8F29C2A1");
const withIncident = () => attachIncidentId(registered(), INCIDENT);
const digestOnly = (digest = `APP-8F29C2A1:${INCIDENT}`) =>
  Object.assign(new Error("An error occurred in the Server Components render."), { digest });

describe("errorAttributes", () => {
  it("returns the code for registered errors, following cause", () => {
    expect(errorAttributes(registered())).toEqual({ "callsign.code": "APP-8F29C2A1" });
    expect(errorAttributes(new Error("wrapped", { cause: registered() }))).toEqual({
      [CODE_ATTRIBUTE]: "APP-8F29C2A1",
    });
  });

  it("includes callsign.incident_id when attached and omits it when absent", () => {
    expect(errorAttributes(withIncident())).toEqual({
      [CODE_ATTRIBUTE]: "APP-8F29C2A1",
      [INCIDENT_ID_ATTRIBUTE]: INCIDENT,
    });
    expect(errorAttributes(attachIncidentId(new Error("unregistered"), INCIDENT))).toEqual({
      [INCIDENT_ID_ATTRIBUTE]: INCIDENT,
    });
  });

  it("falls back to a Callsign digest when the symbol is absent, following cause", () => {
    expect(errorAttributes(digestOnly())).toEqual({
      [CODE_ATTRIBUTE]: "APP-8F29C2A1",
      [INCIDENT_ID_ATTRIBUTE]: INCIDENT,
    });
    expect(errorAttributes(new Error("wrapped", { cause: digestOnly() }))).toEqual({
      [CODE_ATTRIBUTE]: "APP-8F29C2A1",
      [INCIDENT_ID_ATTRIBUTE]: INCIDENT,
    });
  });

  it("prefers the symbol over error.digest when both are present", () => {
    const both = Object.assign(registered(), { digest: "APP-11111111:01J00000000000000000" });
    expect(errorAttributes(both)).toEqual({ [CODE_ATTRIBUTE]: "APP-8F29C2A1" });
  });

  it("ignores non-Callsign digests and never throws on malformed getters or cause cycles", () => {
    expect(errorAttributes(digestOnly("2492184921"))).toEqual({});
    expect(errorAttributes(digestOnly("NEXT_REDIRECT;replace;/login;307;"))).toEqual({});
    expect(errorAttributes(digestOnly("APP-8F29C2A1:not-an-incident"))).toEqual({});

    const throwingDigest = new Error("bad digest");
    Object.defineProperty(throwingDigest, "digest", {
      get() {
        throw new Error("boom");
      },
    });
    expect(errorAttributes(throwingDigest)).toEqual({});

    const throwingDigestWithCause = new Error("outer", { cause: digestOnly() });
    Object.defineProperty(throwingDigestWithCause, "digest", {
      get() {
        throw new Error("boom");
      },
    });
    expect(errorAttributes(throwingDigestWithCause)).toEqual({
      [CODE_ATTRIBUTE]: "APP-8F29C2A1",
      [INCIDENT_ID_ATTRIBUTE]: INCIDENT,
    });

    const throwingCause = new Error("bad cause");
    Object.defineProperty(throwingCause, "cause", {
      get() {
        throw new Error("boom");
      },
    });
    expect(errorAttributes(throwingCause)).toEqual({});

    const cycleA: { cause?: unknown } = {};
    const cycleB: { cause?: unknown } = { cause: cycleA };
    cycleA.cause = cycleB;
    expect(errorAttributes(cycleA)).toEqual({});
  });

  it("returns {} for anything else", () => {
    expect(errorAttributes(new Error("x"))).toEqual({});
    expect(errorAttributes(null)).toEqual({});
    expect(errorAttributes("boom")).toEqual({});
  });
});

describe("sentryIntegration", () => {
  it("tags events whose original exception is registered", () => {
    const event = sentryIntegration().processEvent({ tags: { env: "prod" } }, { originalException: registered() });
    expect(event).toEqual({ tags: { env: "prod", "callsign.code": "APP-8F29C2A1" } });
  });

  it("tags callsign.incident_id for symbol-attached errors and unregistered errors with an incidentId, without overwriting existing tags", () => {
    const tagged = sentryIntegration({ groupByCode: true }).processEvent(
      { tags: { env: "prod" } },
      { originalException: withIncident() },
    );
    expect(tagged).toEqual({
      tags: { env: "prod", [CODE_ATTRIBUTE]: "APP-8F29C2A1", [INCIDENT_ID_ATTRIBUTE]: INCIDENT },
      fingerprint: ["callsign", "APP-8F29C2A1"],
    });

    const unregistered = sentryIntegration({ groupByCode: true }).processEvent(
      {},
      { originalException: attachIncidentId(new Error("plain"), INCIDENT) },
    );
    expect(unregistered).toEqual({ tags: { [INCIDENT_ID_ATTRIBUTE]: INCIDENT } });

    const preserved = sentryIntegration().processEvent(
      { tags: { [INCIDENT_ID_ATTRIBUTE]: "EXISTING-INCIDENT" } },
      { originalException: withIncident() },
    );
    expect(preserved).toEqual({
      tags: { [INCIDENT_ID_ATTRIBUTE]: "EXISTING-INCIDENT", [CODE_ATTRIBUTE]: "APP-8F29C2A1" },
    });
  });

  it("falls back to a Callsign digest on the error or its cause", () => {
    const direct = sentryIntegration({ groupByCode: true }).processEvent({}, { originalException: digestOnly() });
    expect(direct).toEqual({
      tags: { [CODE_ATTRIBUTE]: "APP-8F29C2A1", [INCIDENT_ID_ATTRIBUTE]: INCIDENT },
      fingerprint: ["callsign", "APP-8F29C2A1"],
    });

    const wrapped = sentryIntegration({ groupByCode: true }).processEvent(
      {},
      { originalException: new Error("wrapped", { cause: digestOnly() }) },
    );
    expect(wrapped).toEqual({
      tags: { [CODE_ATTRIBUTE]: "APP-8F29C2A1", [INCIDENT_ID_ATTRIBUTE]: INCIDENT },
      fingerprint: ["callsign", "APP-8F29C2A1"],
    });
  });

  it("leaves other events, transactions and existing tags alone", () => {
    const integration = sentryIntegration({ groupByCode: true });
    expect(integration.processEvent({}, { originalException: new Error("x") })).toEqual({});
    expect(integration.processEvent({}, { originalException: digestOnly("2492184921") })).toEqual({});
    expect(
      integration.processEvent({}, { originalException: digestOnly("NEXT_REDIRECT;replace;/login;307;") }),
    ).toEqual({});
    expect(integration.processEvent({}, { originalException: digestOnly("APP-8F29C2A1:invalid") })).toEqual({});
    expect(integration.processEvent({}, undefined)).toEqual({});
    expect(
      integration.processEvent(
        { tags: { "callsign.code": "MINE" }, fingerprint: ["x"] },
        { originalException: registered() },
      ),
    ).toEqual({ tags: { "callsign.code": "MINE" }, fingerprint: ["x"] });
    expect(
      integration.processEvent({ tags: { "callsign.code": "MINE" } }, { originalException: digestOnly() }),
    ).toEqual({
      tags: { "callsign.code": "MINE", [INCIDENT_ID_ATTRIBUTE]: INCIDENT },
      fingerprint: ["callsign", "MINE"],
    });
  });

  it("groups by code only when asked", () => {
    expect(sentryIntegration().processEvent({}, { originalException: registered() }).fingerprint).toBeUndefined();
    expect(
      sentryIntegration({ groupByCode: true }).processEvent({}, { originalException: registered() }).fingerprint,
    ).toEqual(["callsign", "APP-8F29C2A1"]);
  });

  it("never throws", () => {
    const frozen = Object.freeze({});
    expect(sentryIntegration().processEvent(frozen, { originalException: registered() })).toBe(frozen);

    const throwingDigest = new Error("bad digest");
    Object.defineProperty(throwingDigest, "digest", {
      get() {
        throw new Error("boom");
      },
    });
    expect(sentryIntegration({ groupByCode: true }).processEvent({}, { originalException: throwingDigest })).toEqual(
      {},
    );
  });
});

function fakeSpan(): SpanLike & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    setAttribute: (...a) => calls.push(["setAttribute", ...a]),
    recordException: (...a) => calls.push(["recordException", ...a]),
    setStatus: (...a) => calls.push(["setStatus", ...a]),
  };
}

describe("recordSpanError", () => {
  it("sets the code attribute, records the exception and marks the span as failed", () => {
    const span = fakeSpan();
    const error = registered();
    expect(recordSpanError(span, error)).toBe("APP-8F29C2A1");
    expect(span.calls).toEqual([
      ["setAttribute", "callsign.code", "APP-8F29C2A1"],
      ["recordException", error],
      ["setStatus", { code: 2 }],
    ]);
  });

  it("records unregistered and non-object errors without inventing a code", () => {
    const span = fakeSpan();
    expect(recordSpanError(span, 42, { setStatus: false })).toBeUndefined();
    expect(span.calls).toEqual([["recordException", "42"]]);
  });

  it("sets callsign.incident_id when present on symbol or digest", () => {
    const span = fakeSpan();
    const error = withIncident();
    expect(recordSpanError(span, error)).toBe("APP-8F29C2A1");
    expect(span.calls).toEqual([
      ["setAttribute", "callsign.code", "APP-8F29C2A1"],
      ["setAttribute", "callsign.incident_id", INCIDENT],
      ["recordException", error],
      ["setStatus", { code: 2 }],
    ]);

    const digestSpan = fakeSpan();
    const dErr = digestOnly();
    expect(recordSpanError(digestSpan, dErr)).toBe("APP-8F29C2A1");
    expect(digestSpan.calls).toEqual([
      ["setAttribute", "callsign.code", "APP-8F29C2A1"],
      ["setAttribute", "callsign.incident_id", INCIDENT],
      ["recordException", dErr],
      ["setStatus", { code: 2 }],
    ]);
  });

  it("never throws when the span does", () => {
    const span = {
      setAttribute() {
        throw new Error("ended");
      },
      recordException() {},
      setStatus() {},
    };
    expect(recordSpanError(span, registered())).toBe("APP-8F29C2A1");
  });
});

describe("callsignSpanProcessor", () => {
  it("automatically stamps callsign.code and callsign.incident_id on span.recordException without per-catch wrappers", async () => {
    const processor = callsignSpanProcessor();
    const span = fakeSpan();
    processor.onStart(span);

    const err = withIncident();
    span.recordException(err);
    expect(span.calls).toEqual([
      ["setAttribute", CODE_ATTRIBUTE, "APP-8F29C2A1"],
      ["setAttribute", INCIDENT_ID_ATTRIBUTE, INCIDENT],
      ["recordException", err],
    ]);

    const digestSpan = fakeSpan();
    processor.onStart(digestSpan);
    const dErr = new Error("wrapped", { cause: digestOnly() });
    digestSpan.recordException(dErr);
    expect(digestSpan.calls).toEqual([
      ["setAttribute", CODE_ATTRIBUTE, "APP-8F29C2A1"],
      ["setAttribute", INCIDENT_ID_ATTRIBUTE, INCIDENT],
      ["recordException", dErr],
    ]);

    const codeOnlySpan = fakeSpan();
    processor.onStart(codeOnlySpan);
    const codeOnly = registered();
    codeOnlySpan.recordException(codeOnly);
    expect(codeOnlySpan.calls).toEqual([
      ["setAttribute", CODE_ATTRIBUTE, "APP-8F29C2A1"],
      ["recordException", codeOnly],
    ]);

    processor.onEnd(span);
    await expect(processor.forceFlush()).resolves.toBeUndefined();
    await expect(processor.shutdown()).resolves.toBeUndefined();
  });

  it("stamps late-attached incidentId during onEnding and never double-wraps a span", () => {
    const processor = callsignSpanProcessor();
    const span = fakeSpan();
    processor.onStart(span);
    processor.onStart(span);

    const err = registered();
    span.recordException(err);
    attachIncidentId(err, INCIDENT);
    processor.onEnding?.(span);

    expect(span.calls).toEqual([
      ["setAttribute", CODE_ATTRIBUTE, "APP-8F29C2A1"],
      ["recordException", err],
      ["setAttribute", CODE_ATTRIBUTE, "APP-8F29C2A1"],
      ["setAttribute", INCIDENT_ID_ATTRIBUTE, INCIDENT],
    ]);
  });

  it("never throws on hostile, frozen, or throwing spans", () => {
    const processor = callsignSpanProcessor();
    expect(() => processor.onStart(null as never)).not.toThrow();
    expect(() => processor.onStart(Object.freeze(fakeSpan()))).not.toThrow();
    expect(() => processor.onEnding?.(null as never)).not.toThrow();
    expect(() => processor.onEnd(null)).not.toThrow();

    const recorded: unknown[] = [];
    const throwingAttrSpan = {
      setAttribute() {
        throw new Error("boom");
      },
      recordException(e: unknown) {
        recorded.push(e);
      },
    };
    processor.onStart(throwingAttrSpan);
    const err = withIncident();
    expect(() => throwingAttrSpan.recordException(err)).not.toThrow();
    expect(recorded).toEqual([err]);
  });
});

describe("pinoLogFormatter (with real pino)", () => {
  function logLines(options: Parameters<typeof pinoLogFormatter>[0], log: (l: pino.Logger) => void) {
    const lines: Record<string, unknown>[] = [];
    const stream = new Writable({
      write(chunk, _enc, done) {
        lines.push(JSON.parse(String(chunk)));
        done();
      },
    });
    const logger = pino(
      { formatters: { log: pinoLogFormatter(options) }, ...(options?.errorKey ? { errorKey: options.errorKey } : {}) },
      stream,
    );
    log(logger);
    return lines;
  }

  it("adds top-level callsign.code and callsign.incident_id fields when present", () => {
    const [direct, withId, wrapped, plain, unregistered] = logLines(undefined, (logger) => {
      logger.error(registered(), "checkout failed");
      logger.error(withIncident(), "checkout failed with incident");
      logger.error({ err: new Error("outer", { cause: withIncident() }), orderId: 7 }, "checkout failed");
      logger.info("hello");
      logger.error(new Error("x"));
    });
    expect(direct).toMatchObject({
      "callsign.code": "APP-8F29C2A1",
      msg: "checkout failed",
      err: { message: "card declined" },
    });
    expect(direct).not.toHaveProperty("callsign.incident_id");
    expect(withId).toMatchObject({ "callsign.code": "APP-8F29C2A1", "callsign.incident_id": INCIDENT });
    expect(wrapped).toMatchObject({ "callsign.code": "APP-8F29C2A1", "callsign.incident_id": INCIDENT, orderId: 7 });
    expect(plain).not.toHaveProperty("callsign.code");
    expect(plain).not.toHaveProperty("callsign.incident_id");
    expect(unregistered).not.toHaveProperty("callsign.code");
    expect(unregistered).not.toHaveProperty("callsign.incident_id");
  });

  it("respects a custom errorKey", () => {
    const [line] = logLines({ errorKey: "error" }, (logger) => logger.error(registered()));
    expect(line).toMatchObject({ "callsign.code": "APP-8F29C2A1", error: { message: "card declined" } });
  });
});

describe("captureFailure", () => {
  const fakeSentry = () => {
    const calls: { exception: unknown; hint: unknown }[] = [];
    return { calls, captureException: (exception: unknown, hint?: unknown) => void calls.push({ exception, hint }) };
  };

  it("sends the original error with the code and type tags, plus callsign.incident_id when available", () => {
    const s = fakeSentry();
    const err = new Error("stripe down");
    expect(captureFailure(s, "APP-1A2B3C4D", err)).toBe("APP-1A2B3C4D");
    expect(s.calls).toEqual([
      {
        exception: err,
        hint: { captureContext: { tags: { "callsign.code": "APP-1A2B3C4D", "callsign.type": "failure-site" } } },
      },
    ]);

    const withIdErr = attachIncidentId(new Error("stripe down"), INCIDENT);
    expect(captureFailure(s, "APP-1A2B3C4D", withIdErr)).toBe("APP-1A2B3C4D");
    expect(s.calls[1]).toEqual({
      exception: withIdErr,
      hint: {
        captureContext: {
          tags: {
            "callsign.code": "APP-1A2B3C4D",
            "callsign.type": "failure-site",
            "callsign.incident_id": INCIDENT,
          },
        },
      },
    });
  });

  it("creates an error when none is given, and can group and set a level", () => {
    const s = fakeSentry();
    captureFailure(s, "APP-1A2B3C4D", undefined, { groupByCode: true, level: "warning" });
    expect((s.calls[0]!.exception as Error).message).toBe("Failure site APP-1A2B3C4D");
    expect(s.calls[0]!.hint).toMatchObject({
      captureContext: { fingerprint: ["callsign", "APP-1A2B3C4D"], level: "warning" },
    });
  });

  it("keeps the failure site's code when the error already has one, through sentryIntegration", () => {
    const s = {
      event: undefined as any,
      captureException(e: unknown, hint: any) {
        this.event = sentryIntegration({ groupByCode: true }).processEvent(
          { tags: hint.captureContext.tags, fingerprint: hint.captureContext.fingerprint },
          { originalException: e },
        );
      },
    };
    captureFailure(s, "APP-1A2B3C4D", registered());
    expect(s.event.tags["callsign.code"]).toBe("APP-1A2B3C4D");
    expect(s.event.fingerprint).toEqual(["callsign", "APP-1A2B3C4D"]);
  });

  it("does not tag an event whose callsign.code tag is empty or not a string while still grouping by code (sentryIntegration)", () => {
    for (const bad of ["", null, 42]) {
      const event = sentryIntegration({ groupByCode: true }).processEvent(
        { tags: { [CODE_ATTRIBUTE]: bad } },
        { originalException: registered() },
      );
      expect(event.tags?.[CODE_ATTRIBUTE]).toBe("APP-8F29C2A1");
      expect(event.fingerprint).toEqual(["callsign", "APP-8F29C2A1"]);
    }
  });

  it("ignores anything that is not a code and never throws", () => {
    const s = fakeSentry();
    expect(captureFailure(s, "nope", new Error("x"))).toBeUndefined();
    expect(captureFailure(s, undefined as never)).toBeUndefined();
    expect(s.calls).toHaveLength(0);
    expect(
      captureFailure(
        {
          captureException: () => {
            throw new Error("sdk");
          },
        },
        "APP-1A2B3C4D",
      ),
    ).toBeUndefined();
  });
});
