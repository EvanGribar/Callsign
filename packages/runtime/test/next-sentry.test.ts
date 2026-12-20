// What the real Sentry SDK (@sentry/core) does with errors that carry a Next.js digest.
// This verifies the SDK side only: the event the SDK builds, and its fingerprint. How Sentry's backend
// then groups events into issues is not run here (it needs a Sentry project); the grouping inputs the
// SDK sends are what is checked.
import * as Sentry from "@sentry/core";
import { describe, expect, it } from "vitest";
import { captureFailure, sentryIntegration } from "../src/observability.js";
import { identify } from "../src/next.js";

const CODE = "APP-8F29C2A1";

class TestClient extends Sentry.Client {
  eventFromException(exception: unknown, hint?: Sentry.EventHint) {
    return Promise.resolve(Sentry.eventFromUnknownInput(this as never, (() => []) as never, exception, hint));
  }
  eventFromMessage(message: string) {
    return Promise.resolve({ message, level: "info" as const });
  }
}

async function capture(integrations: unknown[], errors: unknown[]): Promise<Sentry.Event[]> {
  const events: Sentry.Event[] = [];
  const client = new TestClient({
    dsn: "https://public@example.com/1",
    integrations: integrations as never,
    transport: () => Sentry.createTransport({ recordDroppedEvent: () => {} }, async () => ({ statusCode: 200 })),
    stackParser: () => [],
    beforeSend: (event) => {
      events.push(event);
      return null;
    },
  } as never);
  Sentry.setCurrentClient(client);
  client.init();
  for (const e of errors) Sentry.captureException(e);
  await client.flush(500);
  await new Promise((r) => setTimeout(r, 30));
  return events;
}

/** The same throw site, called twice: two occurrences. */
const occurrence = () => identify(new Error("Payment failed"), CODE) as Error & { digest: string };

/** Simulates what Next.js sends across an RSC boundary in production: generic message + digest, no symbol. */
const rscSerializedOccurrence = () => {
  const serverError = occurrence();
  return Object.assign(new Error("An error occurred in the Server Components render."), { digest: serverError.digest });
};

describe("the real Sentry SDK with identify from @callsign/runtime/next", () => {
  it("two occurrences get different digests but the same code tag and the same grouping inputs", async () => {
    const a = occurrence();
    const b = occurrence();
    expect(a.digest).not.toBe(b.digest);
    const [ea, eb] = await capture([sentryIntegration()], [a, b]);
    expect(ea!.tags).toMatchObject({ "callsign.code": CODE });
    expect(eb!.tags).toMatchObject({ "callsign.code": CODE });
    // What Sentry groups on when there is no fingerprint: the exception type, value and stack.
    expect(ea!.exception?.values?.[0]?.type).toBe(eb!.exception?.values?.[0]?.type);
    expect(ea!.exception?.values?.[0]?.value).toBe(eb!.exception?.values?.[0]?.value);
    expect(ea!.fingerprint).toBeUndefined();
    expect(eb!.fingerprint).toBeUndefined();
  });

  it("with groupByCode, every occurrence has the same fingerprint, tags callsign.incident_id, and keeps the incident ID out of grouping inputs", async () => {
    const a = occurrence();
    const b = occurrence();
    const [ea, eb] = await capture([sentryIntegration({ groupByCode: true })], [a, b]);
    expect(ea!.fingerprint).toEqual(["callsign", CODE]);
    expect(eb!.fingerprint).toEqual(["callsign", CODE]);
    for (const [event, error] of [
      [ea!, a],
      [eb!, b],
    ] as const) {
      const incidentId = error.digest.split(":")[1]!;
      expect(event.tags?.["callsign.incident_id"]).toBe(incidentId);
      expect(JSON.stringify({ ...event, tags: { ...event.tags, "callsign.incident_id": undefined } })).not.toContain(
        incidentId,
      );
    }
  });

  it("recovers callsign.code, callsign.incident_id, and groupByCode fingerprints for RSC-serialized errors that carry only error.digest", async () => {
    const a = rscSerializedOccurrence();
    const b = rscSerializedOccurrence();
    expect(a.digest).not.toBe(b.digest);

    const [plainA, plainB] = await capture([sentryIntegration()], [a, b]);
    expect(plainA!.tags).toMatchObject({ "callsign.code": CODE, "callsign.incident_id": a.digest.split(":")[1]! });
    expect(plainB!.tags).toMatchObject({ "callsign.code": CODE, "callsign.incident_id": b.digest.split(":")[1]! });
    expect(plainA!.fingerprint).toBeUndefined();
    expect(plainB!.fingerprint).toBeUndefined();

    const c = rscSerializedOccurrence();
    const d = rscSerializedOccurrence();
    const [groupedC, groupedD] = await capture([sentryIntegration({ groupByCode: true })], [c, d]);
    expect(groupedC!.tags).toMatchObject({ "callsign.code": CODE, "callsign.incident_id": c.digest.split(":")[1]! });
    expect(groupedD!.tags).toMatchObject({ "callsign.code": CODE, "callsign.incident_id": d.digest.split(":")[1]! });
    expect(groupedC!.fingerprint).toEqual(["callsign", CODE]);
    expect(groupedD!.fingerprint).toEqual(["callsign", CODE]);
    for (const [event, error] of [
      [groupedC!, c],
      [groupedD!, d],
    ] as const) {
      const incidentId = error.digest.split(":")[1]!;
      expect(JSON.stringify({ ...event, tags: { ...event.tags, "callsign.incident_id": undefined } })).not.toContain(
        incidentId,
      );
    }
  });

  it("leaves RSC-serialized errors with non-Callsign digests untagged and ungrouped", async () => {
    const nextHashError = Object.assign(new Error("An error occurred in the Server Components render."), {
      digest: "2492184921",
    });
    const [event] = await capture([sentryIntegration({ groupByCode: true })], [nextHashError]);
    expect(event!.tags?.["callsign.code"]).toBeUndefined();
    expect(event!.fingerprint).toBeUndefined();
  });

  it("the digest is not in the event unless the app turns on extra error data, and then only as context data", async () => {
    const a = occurrence();
    const plain = await capture([sentryIntegration()], [a]);
    expect(JSON.stringify(plain[0])).not.toContain(a.digest);

    // Sentry ignores an error object it has already captured, so these are two new occurrences.
    const c = occurrence();
    const d = occurrence();
    const withExtra = await capture(
      [Sentry.extraErrorDataIntegration(), sentryIntegration({ groupByCode: true })],
      [c, d],
    );
    expect(withExtra[0]!.fingerprint).toEqual(withExtra[1]!.fingerprint);
    expect(withExtra[0]!.exception?.values?.[0]?.value).toBe(withExtra[1]!.exception?.values?.[0]?.value);
    // With extraErrorDataIntegration the digest is added as context data (`contexts.Error`), which
    // Sentry shows but does not group on; nothing else in the event has it.
    for (const [event, error] of [
      [withExtra[0]!, c],
      [withExtra[1]!, d],
    ] as const) {
      expect(event.contexts?.Error).toEqual({ digest: error.digest });
      expect(JSON.stringify({ ...event, contexts: undefined, extra: undefined })).not.toContain(error.digest);
    }
  });
});

describe("captureFailure on a real Sentry Scope", () => {
  it("keeps tags, fingerprint and level (a Scope does not parse bare hints)", async () => {
    const events: Sentry.Event[] = [];
    const client = new TestClient({
      dsn: "https://public@example.com/1",
      integrations: [],
      transport: () => Sentry.createTransport({ recordDroppedEvent: () => {} }, async () => ({ statusCode: 200 })),
      stackParser: () => [],
      beforeSend: (event: Sentry.Event) => {
        events.push(event);
        return null;
      },
    } as never);
    const scope = new Sentry.Scope();
    scope.setClient(client);
    client.init();
    captureFailure(scope, CODE, new Error("x"), { groupByCode: true, level: "warning" });
    await client.flush(500);
    await new Promise((r) => setTimeout(r, 30));
    expect(events).toHaveLength(1);
    expect(events[0]!.tags).toMatchObject({ "callsign.code": CODE, "callsign.type": "failure-site" });
    expect(events[0]!.fingerprint).toEqual(["callsign", CODE]);
    expect(events[0]!.level).toBe("warning");
  });
});
