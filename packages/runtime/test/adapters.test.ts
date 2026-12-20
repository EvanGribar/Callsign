import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachIncidentId, getIncidentId, identify } from "../src/index.js";
import { callsignErrorHandler as expressHandler } from "../src/express.js";
import { callsignErrorHandler as fastifyHandler } from "../src/fastify.js";
import { callsignErrorHandler as honoHandler } from "../src/hono.js";
import { INCIDENT_ID_ATTRIBUTE, sentryIntegration } from "../src/observability.js";

const CODE = "BILLING-8F29C2A1";
const registered = () => identify(new Error("card 4242 declined for alice@example.com"), CODE);
const SECRET = /4242|alice|declined|at .*\.ts/;

afterEach(() => vi.restoreAllMocks());
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});

async function expectProblem(res: Response, status: number, code?: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toMatch(/^application\/problem\+json/);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const text = await res.text();
  const body = JSON.parse(text);
  // The random incident id can contain any digits, including ones SECRET looks for.
  expect(JSON.stringify({ ...body, incidentId: undefined })).not.toMatch(SECRET);
  expect(body).toMatchObject({ type: "about:blank", status, incidentId: expect.stringMatching(/^[0-9A-Z]{20}$/) });
  if (code) expect(body.code).toBe(code);
  else expect(body).not.toHaveProperty("code");
  return body;
}

async function serve(app: express.Express) {
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { fetch: (path: string) => fetch(base + path), close: () => new Promise((r) => server.close(r)) };
}

describe("express", () => {
  it("discards headers describing the original response body", async () => {
    const app = express();
    app.get("/", (_req, res) => {
      res.setHeader("Content-Length", "2");
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("ETag", '"original"');
      throw registered();
    });
    app.use(expressHandler({ onError: () => {} }));
    const s = await serve(app);
    try {
      const response = await s.fetch("/");
      expect(response.headers.has("etag")).toBe(false);
      expect(response.headers.has("content-encoding")).toBe(false);
      await expectProblem(response, 500, CODE);
    } finally {
      await s.close();
    }
  });

  it("contains rejected logger promises without delaying the response", () => {
    const handler = expressHandler({
      onError: async () => {
        throw new Error("async logger failed");
      },
    });
    const end = vi.fn();
    handler(registered(), {}, { headersSent: false, statusCode: 200, setHeader: vi.fn(), end }, vi.fn());
    expect(end).toHaveBeenCalledOnce();
  });

  it("answers with a problem carrying only the code", async () => {
    const log = quiet();
    const app = express();
    app.get("/pay", () => {
      throw new Error("wrapped", { cause: registered() });
    });
    app.get("/plain", () => {
      throw new Error("db password=hunter2");
    });
    app.get("/async", async () => {
      throw registered();
    });
    app.use(expressHandler());
    const s = await serve(app);
    try {
      const body = await expectProblem(await s.fetch("/pay?token=abc"), 500, CODE);
      expect(body).toMatchObject({ title: "Internal Server Error", instance: "/pay" });
      expect(log.mock.calls[0]![0]).toBe(`[callsign] ${CODE} incident=${body.incidentId}`);
      expect(await (await s.fetch("/plain")).text()).not.toContain("hunter2");
      await expectProblem(await s.fetch("/async"), 500, CODE);
    } finally {
      await s.close();
    }
  });

  it("keeps 4xx statuses and lets the user opt in to detail", async () => {
    const app = express();
    app.use(express.json());
    app.post("/", () => {});
    app.get("/teapot", () => {
      throw Object.assign(registered(), { status: 418 });
    });
    app.use(
      expressHandler({
        onError: () => {},
        problem: (_error, info) => (info.code ? { detail: "Payment could not be completed." } : {}),
      }),
    );
    const s = await serve(app);
    try {
      const bad = await fetch((await s.fetch("/")).url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      });
      await expectProblem(bad, 400);
      const body = await expectProblem(await s.fetch("/teapot"), 418, CODE);
      expect(body.detail).toBe("Payment could not be completed.");
    } finally {
      await s.close();
    }
  });

  it("hands errors to Express once the response has started", () => {
    const next = vi.fn();
    const error = registered();
    expressHandler()(error, {}, { headersSent: true, statusCode: 200, setHeader: () => {}, end: () => {} }, next);
    expect(next).toHaveBeenCalledWith(error);
  });
});

describe("hono", () => {
  it("answers with a problem carrying only the code", async () => {
    quiet();
    const app = new Hono();
    app.get("/pay", () => {
      throw registered();
    });
    app.get("/plain", () => {
      throw new Error("db password=hunter2");
    });
    app.onError(honoHandler());
    const body = await expectProblem(await app.request("/pay?x=1"), 500, CODE);
    expect(body.instance).toBe("/pay");
    await expectProblem(await app.request("/plain"), 500);
  });

  it("keeps an unregistered HTTPException's own response, but not a registered one's message", async () => {
    const app = new Hono();
    app.get("/auth", () => {
      throw new HTTPException(401, { message: "Sign in first" });
    });
    app.get("/registered", () => {
      throw identify(new HTTPException(403, { message: "user alice@example.com is banned" }), CODE);
    });
    app.onError(honoHandler({ onError: () => {} }));
    const auth = await app.request("/auth");
    expect(auth.status).toBe(401);
    expect(await auth.text()).toBe("Sign in first");
    await expectProblem(await app.request("/registered"), 403, CODE);
  });

  it("survives throwing callbacks", async () => {
    const app = new Hono();
    app.get("/", () => {
      throw registered();
    });
    app.onError(
      honoHandler({
        onError: () => {
          throw new Error("logger down");
        },
        problem: () => {
          throw new Error("mapper bug");
        },
      }),
    );
    await expectProblem(await app.request("/"), 500, CODE);
  });
});

describe("fastify", () => {
  it("answers with a problem carrying only the code", async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: { level: "error", stream: { write: (l: string) => lines.push(l) } } });
    app.setErrorHandler(fastifyHandler());
    app.get("/pay", async () => {
      throw registered();
    });
    app.post("/typed", { schema: { body: { type: "object", required: ["amount"] } } }, async () => "ok");
    const res = await app.inject({ method: "GET", url: "/pay?token=abc" });
    const body = await expectProblem(
      new Response(res.body, { status: res.statusCode, headers: res.headers as HeadersInit }),
      500,
      CODE,
    );
    expect(body.instance).toBe("/pay");
    const logged = JSON.parse(lines[0]!);
    expect(logged).toMatchObject({ level: 50, "callsign.code": CODE, incidentId: body.incidentId });

    const invalid = await app.inject({ method: "POST", url: "/typed", payload: {} });
    await expectProblem(
      new Response(invalid.body, { status: invalid.statusCode, headers: invalid.headers as HeadersInit }),
      400,
    );
    await app.close();
  });
});

describe("incidentId propagation across Express, Hono, and Fastify", () => {
  const EXISTING_INCIDENT = "01M9HQN008CAYR3G26A1";

  it("Express attaches incidentId before onError so Sentry sees the same ID as the response, and reuses existing IDs", async () => {
    const seen: Array<{ attached: string | undefined; infoId: string; sentryTag: unknown }> = [];
    const app = express();
    app.get("/fresh", () => {
      throw registered();
    });
    app.get("/reused", () => {
      throw attachIncidentId(registered(), EXISTING_INCIDENT);
    });
    app.use(
      expressHandler({
        onError: (err, info) => {
          const event = sentryIntegration().processEvent({}, { originalException: err });
          seen.push({
            attached: getIncidentId(err),
            infoId: info.incidentId,
            sentryTag: event.tags?.[INCIDENT_ID_ATTRIBUTE],
          });
        },
      }),
    );
    const s = await serve(app);
    try {
      const freshBody = await expectProblem(await s.fetch("/fresh"), 500, CODE);
      expect(seen[0]).toEqual({
        attached: freshBody.incidentId,
        infoId: freshBody.incidentId,
        sentryTag: freshBody.incidentId,
      });

      const reusedBody = await expectProblem(await s.fetch("/reused"), 500, CODE);
      expect(reusedBody.incidentId).toBe(EXISTING_INCIDENT);
      expect(seen[1]).toEqual({ attached: EXISTING_INCIDENT, infoId: EXISTING_INCIDENT, sentryTag: EXISTING_INCIDENT });
    } finally {
      await s.close();
    }
  });

  it("Hono attaches incidentId before onError and reuses existing IDs", async () => {
    const seen: Array<{ attached: string | undefined; infoId: string; sentryTag: unknown }> = [];
    const app = new Hono();
    app.get("/fresh", () => {
      throw registered();
    });
    app.get("/reused", () => {
      throw attachIncidentId(registered(), EXISTING_INCIDENT);
    });
    app.onError(
      honoHandler({
        onError: (err, info) => {
          const event = sentryIntegration().processEvent({}, { originalException: err });
          seen.push({
            attached: getIncidentId(err),
            infoId: info.incidentId,
            sentryTag: event.tags?.[INCIDENT_ID_ATTRIBUTE],
          });
        },
      }),
    );
    const freshBody = await expectProblem(await app.request("/fresh"), 500, CODE);
    expect(seen[0]).toEqual({
      attached: freshBody.incidentId,
      infoId: freshBody.incidentId,
      sentryTag: freshBody.incidentId,
    });

    const reusedBody = await expectProblem(await app.request("/reused"), 500, CODE);
    expect(reusedBody.incidentId).toBe(EXISTING_INCIDENT);
    expect(seen[1]).toEqual({ attached: EXISTING_INCIDENT, infoId: EXISTING_INCIDENT, sentryTag: EXISTING_INCIDENT });
  });

  it("Fastify attaches incidentId before onError and reuses existing IDs", async () => {
    const seen: Array<{ attached: string | undefined; infoId: string; sentryTag: unknown }> = [];
    const app = Fastify();
    app.setErrorHandler(
      fastifyHandler({
        onError: (err, info) => {
          const event = sentryIntegration().processEvent({}, { originalException: err });
          seen.push({
            attached: getIncidentId(err),
            infoId: info.incidentId,
            sentryTag: event.tags?.[INCIDENT_ID_ATTRIBUTE],
          });
        },
      }),
    );
    app.get("/fresh", async () => {
      throw registered();
    });
    app.get("/reused", async () => {
      throw attachIncidentId(registered(), EXISTING_INCIDENT);
    });

    const freshRes = await app.inject({ method: "GET", url: "/fresh" });
    const freshBody = await expectProblem(
      new Response(freshRes.body, { status: freshRes.statusCode, headers: freshRes.headers as HeadersInit }),
      500,
      CODE,
    );
    expect(seen[0]).toEqual({
      attached: freshBody.incidentId,
      infoId: freshBody.incidentId,
      sentryTag: freshBody.incidentId,
    });

    const reusedRes = await app.inject({ method: "GET", url: "/reused" });
    const reusedBody = await expectProblem(
      new Response(reusedRes.body, { status: reusedRes.statusCode, headers: reusedRes.headers as HeadersInit }),
      500,
      CODE,
    );
    expect(reusedBody.incidentId).toBe(EXISTING_INCIDENT);
    expect(seen[1]).toEqual({ attached: EXISTING_INCIDENT, infoId: EXISTING_INCIDENT, sentryTag: EXISTING_INCIDENT });
    await app.close();
  });
});
