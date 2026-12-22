import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callsignErrorHandler as expressHandler } from "../src/express.js";
import { callsignErrorHandler as fastifyHandler, type FastifyReplyLike } from "../src/fastify.js";
import { callsignErrorHandler as honoHandler } from "../src/hono.js";
import { problemResponse, stringifyProblem, toProblemDetails } from "../src/http.js";
import { createIncidentId, findErrorCode, getErrorCode, identify, isIdentified } from "../src/index.js";
import { withCallsign } from "../src/next.js";

const INCIDENT = /^[0-9A-HJKMNP-TV-Z]{20}$/;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("identify with an empty code", () => {
  it("ignores an empty string and lets a later real code through", () => {
    const e = new Error("x");
    expect(identify(e, "")).toBe(e);
    expect(isIdentified(e)).toBe(false);
    expect(getErrorCode(e)).toBeUndefined();
    identify(e, "APP-12345678");
    expect(getErrorCode(e)).toBe("APP-12345678");
  });

  it("does not stop findErrorCode at an outer error carrying an empty stored code", () => {
    const inner = identify(new Error("inner"), "APP-11111111");
    const outer = new Error("outer", { cause: inner });
    Object.defineProperty(outer, Symbol.for("callsign.code"), { value: "" });
    expect(findErrorCode(outer)).toBe("APP-11111111");
    expect(toProblemDetails(identify(new Error("y"), "")).code).toBeUndefined();
  });
});

describe("createIncidentId robustness", () => {
  it("handles non-finite timestamps", () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      const id = createIncidentId(bad);
      expect(id).toMatch(INCIDENT);
      expect(id.startsWith("0000000000")).toBe(false);
    }
  });

  it("falls back to Math.random when crypto.getRandomValues throws", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: () => {
        throw new Error("restricted runtime");
      },
    });
    expect(createIncidentId()).toMatch(INCIDENT);
    expect(toProblemDetails(new Error("x")).incidentId).toMatch(INCIDENT);
  });
});

describe("custom problem options", () => {
  const caught = () => {
    const e = Object.assign(new Error("nope"), { status: 404 });
    return e;
  };

  it("explicit undefined keys do not clobber the status or instance defaults (Hono)", async () => {
    const app = new Hono();
    app.get("/missing", () => {
      throw caught();
    });
    app.onError(honoHandler({ onError: () => {}, problem: { status: undefined, instance: undefined } }));
    const res = await app.request("/missing");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ status: 404, instance: "/missing" });
  });

  it("honors a custom incidentId string or false (Hono)", async () => {
    const make = (incidentId: string | false) => {
      const app = new Hono();
      app.get("/", () => {
        throw new Error("x");
      });
      app.onError(honoHandler({ onError: () => {}, problem: { incidentId } }));
      return app;
    };
    expect((await (await make("CUSTOM-INCIDENT").request("/")).json()).incidentId).toBe("CUSTOM-INCIDENT");
    expect(await (await make(false).request("/")).json()).not.toHaveProperty("incidentId");
  });

  it("applies the same merge in withCallsign", async () => {
    const wrapped = withCallsign(
      async () => {
        throw new Error("x");
      },
      { onError: () => {}, rethrow: () => {}, problem: { status: undefined, instance: undefined, incidentId: false } },
    );
    const res = await wrapped(new Request("http://localhost/orders"));
    const body = await res.json();
    expect(body).toMatchObject({ status: 500, instance: "/orders" });
    expect(body).not.toHaveProperty("incidentId");
    const keep = withCallsign(
      async () => {
        throw new Error("x");
      },
      { onError: () => {}, rethrow: () => {}, problem: { incidentId: "MINE" } },
    );
    expect((await (await keep(new Request("http://localhost/"))).json()).incidentId).toBe("MINE");
  });
});

describe("non-serializable extensions", () => {
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const cases: Record<string, Record<string, unknown>> = {
    circular: { req: circular, keep: "ok" },
    bigint: { n: 1n, keep: "ok" },
    throwingToJSON: {
      bad: {
        toJSON() {
          throw new Error("boom");
        },
      },
      keep: "ok",
    },
  };

  for (const [name, extensions] of Object.entries(cases)) {
    it(`stringifyProblem drops only the offending member (${name})`, () => {
      const parsed = JSON.parse(stringifyProblem(toProblemDetails(new Error("x"), { extensions })));
      expect(parsed).toMatchObject({ status: 500, keep: "ok" });
      expect(parsed).not.toHaveProperty("req");
      expect(parsed).not.toHaveProperty("n");
      expect(parsed).not.toHaveProperty("bad");
    });

    it(`problemResponse does not throw (${name})`, async () => {
      const res = problemResponse(toProblemDetails(new Error("x"), { extensions }));
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ keep: "ok" });
    });
  }

  it("the Express handler still answers", async () => {
    const app = express();
    app.get("/", () => {
      throw new Error("x");
    });
    app.use(expressHandler({ onError: () => {}, problem: { extensions: cases.bigint } }));
    const server = app.listen(0);
    await new Promise((r) => server.once("listening", r));
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ status: 500, keep: "ok" });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("the Fastify handler still answers", async () => {
    const app = Fastify();
    app.setErrorHandler(fastifyHandler({ onError: () => {}, problem: { extensions: cases.circular } }));
    app.get("/", async () => {
      throw new Error("x");
    });
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ status: 500, keep: "ok" });
    await app.close();
  });
});

describe("fastify header hygiene and sent guard", () => {
  it("discards headers describing the original response body", async () => {
    const app = Fastify();
    app.setErrorHandler(fastifyHandler({ onError: () => {} }));
    app.get("/", async (_req, reply) => {
      reply.header("etag", '"original"');
      reply.header("content-encoding", "gzip");
      throw new Error("x");
    });
    const res = await app.inject({ method: "GET", url: "/" });
    expect(res.statusCode).toBe(500);
    expect(res.headers).not.toHaveProperty("etag");
    expect(res.headers).not.toHaveProperty("content-encoding");
    expect(res.json()).toMatchObject({ status: 500 });
    await app.close();
  });

  it("writes nothing when the reply was already sent", () => {
    const reply: FastifyReplyLike = {
      sent: true,
      code: vi.fn(() => reply),
      header: vi.fn(() => reply),
      send: vi.fn(() => reply),
      removeHeader: vi.fn(),
    };
    const onError = vi.fn();
    const result = fastifyHandler({ onError })(new Error("x"), { url: "/" }, reply);
    expect(result).toBe(reply);
    expect(reply.send).not.toHaveBeenCalled();
    expect(reply.code).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);

    const raw: FastifyReplyLike = { ...reply, sent: false, raw: { headersSent: true } };
    fastifyHandler({ onError })(new Error("x"), { url: "/" }, raw);
    expect(raw.send).not.toHaveBeenCalled();
  });
});

describe("http typing and titles", () => {
  it("accepts all supported ProblemHeadersInit forms and preserves multi-value headers", () => {
    const fromRecord = problemResponse(toProblemDetails(null), {
      headers: { "x-request-id": "req-1", "retry-after": "10" },
    });
    expect(fromRecord.headers.get("x-request-id")).toBe("req-1");
    expect(fromRecord.headers.get("retry-after")).toBe("10");

    const fromHeaders = problemResponse(toProblemDetails(null), {
      headers: new Headers([["retry-after", "5"], ["x-multi", "one"], ["x-multi", "two"]]),
    });
    expect(fromHeaders.headers.get("retry-after")).toBe("5");
    expect(fromHeaders.headers.get("x-multi")).toBe("one, two");

    const fromTuples = problemResponse(toProblemDetails(null), {
      headers: [["x-a", "b"], ["x-a", "c"]] as const,
    });
    expect(fromTuples.headers.get("x-a")).toBe("b, c");

    function* headerGenerator(): Generator<readonly [string, string]> {
      yield ["x-gen", "first"];
      yield ["x-gen", "second"];
    }
    const fromIterable = problemResponse(toProblemDetails(null), { headers: headerGenerator() });
    expect(fromIterable.headers.get("x-gen")).toBe("first, second");

    const fromMap = problemResponse(toProblemDetails(null), { headers: new Map([["x-map", "ok"]]) });
    expect(fromMap.headers.get("x-map")).toBe("ok");
  });

  it("always enforces content-type and cache-control over caller-supplied headers", () => {
    const fromRecord = problemResponse(toProblemDetails(null), {
      headers: { "Content-Type": "text/plain", "Cache-Control": "public, max-age=60", "x-keep": "yes" },
    });
    expect(fromRecord.headers.get("content-type")).toBe("application/problem+json");
    expect(fromRecord.headers.get("cache-control")).toBe("no-store");
    expect(fromRecord.headers.get("x-keep")).toBe("yes");

    const fromTuples = problemResponse(toProblemDetails(null), {
      headers: [["content-type", "text/html"], ["cache-control", "max-age=3600"], ["x-keep", "tuple"]],
    });
    expect(fromTuples.headers.get("content-type")).toBe("application/problem+json");
    expect(fromTuples.headers.get("cache-control")).toBe("no-store");
    expect(fromTuples.headers.get("x-keep")).toBe("tuple");
  });

  it("has standard titles for common 4xx/5xx statuses", () => {
    const title = (status: number) => toProblemDetails(null, { status }).title;
    expect(title(402)).toBe("Payment Required");
    expect(title(408)).toBe("Request Timeout");
    expect(title(418)).toBe("I'm a Teapot");
    expect(title(428)).toBe("Precondition Required");
    expect(title(451)).toBe("Unavailable For Legal Reasons");
    expect(title(599)).toBe("Error");
  });
});

interface ContractNode {
  code?: string;
  cause?: ContractNode;
  children?: ContractNode[];
}

interface RuntimeContract {
  maxDepth: number;
  identifyCases: Array<{
    id: string;
    steps: Array<{ code: string; expectIdentified: boolean; expectCode: string | null }>;
  }>;
  findCases: Array<{
    id: string;
    kind: "node" | "depth-chain" | "cycle";
    requires: string[];
    node?: ContractNode;
    depth?: number;
    leafCode?: string;
    cycleType?: "cause" | "multi-error";
    expectGetCode?: string | null;
    expectFindCode: string | null;
  }>;
}

const runtimeContract: RuntimeContract = JSON.parse(
  readFileSync(new URL("../../../spec/conformance/runtime-contract.json", import.meta.url), "utf8"),
);

function buildContractError(spec: ContractNode): Error {
  const cause = spec.cause ? buildContractError(spec.cause) : undefined;
  const err = spec.children
    ? new AggregateError(
        spec.children.map(buildContractError),
        "agg",
        cause !== undefined ? { cause } : undefined,
      )
    : new Error("err", cause !== undefined ? { cause } : undefined);
  return spec.code !== undefined ? identify(err, spec.code) : err;
}

describe("shared runtime conformance vectors", () => {
  for (const tc of runtimeContract.identifyCases) {
    it(`identify: ${tc.id}`, () => {
      const err = new Error(tc.id);
      for (const step of tc.steps) {
        expect(identify(err, step.code)).toBe(err);
        expect(isIdentified(err)).toBe(step.expectIdentified);
        expect(getErrorCode(err)).toBe(step.expectCode ?? undefined);
      }
    });
  }

  for (const tc of runtimeContract.findCases) {
    it(`find: ${tc.id}`, () => {
      if (tc.kind === "node") {
        const err = buildContractError(tc.node!);
        expect(getErrorCode(err)).toBe(tc.expectGetCode ?? undefined);
        expect(findErrorCode(err)).toBe(tc.expectFindCode ?? undefined);
      } else if (tc.kind === "depth-chain") {
        let cur: Error = identify(new Error("leaf"), tc.leafCode!);
        for (let i = 0; i < tc.depth!; i++) cur = new Error(`wrap-${i}`, { cause: cur });
        expect(findErrorCode(cur)).toBe(tc.expectFindCode ?? undefined);
      } else if (tc.kind === "cycle") {
        if (tc.cycleType === "cause") {
          const a = new Error("a") as Error & { cause?: unknown };
          const b = new Error("b", { cause: a });
          a.cause = b;
          expect(findErrorCode(a)).toBe(tc.expectFindCode ?? undefined);
        } else {
          const agg = new AggregateError([], "cycle");
          agg.errors.push(agg);
          expect(findErrorCode(agg)).toBe(tc.expectFindCode ?? undefined);
        }
      }
    });
  }
});

describe("AggregateError edge cases", () => {
  it("finds a code inside Promise.any rejections", async () => {
    const err = await Promise.any([
      Promise.reject(new Error("plain")),
      Promise.reject(identify(new Error("coded"), "APP-77777777")),
    ]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AggregateError);
    expect(findErrorCode(err)).toBe("APP-77777777");
  });

  it("handles throwing errors and cause getters without throwing", () => {
    const throwingErrors = Object.defineProperty(new Error("bad-errors"), "errors", {
      get() {
        throw new Error("boom");
      },
    });
    expect(findErrorCode(throwingErrors)).toBeUndefined();

    const throwingCauseWithErrors = new AggregateError([identify(new Error("child"), "APP-88888888")], "agg");
    Object.defineProperty(throwingCauseWithErrors, "cause", {
      get() {
        throw new Error("cause boom");
      },
    });
    expect(findErrorCode(throwingCauseWithErrors)).toBe("APP-88888888");

    const throwingElement: unknown[] = [];
    Object.defineProperty(throwingElement, 0, {
      enumerable: true,
      get() {
        throw new Error("elem boom");
      },
    });
    const aggWithBadElem = Object.assign(new Error("bad-elem"), { errors: throwingElement });
    expect(findErrorCode(aggWithBadElem)).toBeUndefined();

    const nonArrayErrors = Object.assign(new Error("non-array"), { errors: "not-an-array" });
    expect(findErrorCode(nonArrayErrors)).toBeUndefined();
  });

  it("records nodes visited at maxDepth so shorter later paths do not re-enter them", () => {
    const x = identify(new Error("x"), "APP-11111111");
    const y = identify(new Error("y"), "APP-22222222");
    const shared = new Error("shared", { cause: x });
    const wrapper = new Error("wrapper", { cause: shared });
    const root = new AggregateError([wrapper, shared, y], "root");
    expect(findErrorCode(root, 2)).toBe("APP-22222222");
  });
});
