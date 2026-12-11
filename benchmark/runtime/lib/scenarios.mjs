// Benchmark scenarios. Each group pairs a plain-JavaScript baseline with the Callsign equivalent
// doing the same user-visible job, so the difference is the cost of adopting Callsign.
//
// A scenario is `(n) => void`. Results are folded into `sink` so the engine cannot remove the work.

export let sink = 0;
const keep = (v) => {
  sink = (sink + (v === undefined || v === null ? 1 : 2)) | 0;
};

const CODE = "APP-8F29C2A1";
const quiet = () => {};

export async function buildGroups(rt) {
  const { identify, getErrorCode, findErrorCode, isIdentified, createIncidentId } = rt.core;
  const { toProblemDetails, problemResponse } = rt.http;

  // ---- fixtures -----------------------------------------------------------------------------
  const plain = new Error("boom");
  const tagged = identify(new Error("boom"), CODE);
  const wrapped3 = new Error("outer", { cause: new Error("mid", { cause: identify(new Error("inner"), CODE) }) });
  const wrapped3Miss = new Error("outer", { cause: new Error("mid", { cause: new Error("inner") }) });

  const makeRes = () => {
    const res = {
      headersSent: false,
      statusCode: 200,
      body: "",
      setHeader() {},
      end(b) {
        res.body = b;
      },
    };
    return res;
  };
  const expressReq = { originalUrl: "/orders/42?x=1" };
  const honoCtx = { req: { path: "/orders/42" } };
  const fastifyReq = { url: "/orders/42?x=1", log: { error: quiet } };
  const makeReply = () => {
    const reply = {
      code: () => reply,
      header: () => reply,
      send: (p) => {
        reply.payload = p;
        return reply;
      },
    };
    return reply;
  };
  const webRequest = new Request("http://localhost/orders/42");

  const expressPlain = (error, req, res) => {
    res.statusCode = 500;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "Internal Server Error" }));
  };
  const expressCallsign = rt.express.callsignErrorHandler({ onError: quiet });
  const honoPlain = () =>
    new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500, headers: { "content-type": "application/json" } });
  const honoCallsign = rt.hono.callsignErrorHandler({ onError: quiet });
  const fastifyPlain = (error, request, reply) =>
    reply.code(500).header("content-type", "application/json").send(JSON.stringify({ error: "Internal Server Error" }));
  const fastifyCallsign = rt.fastify.callsignErrorHandler({ onError: quiet });
  const nextPlain = async () => {
    try {
      throw new Error("boom");
    } catch {
      return new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
    }
  };
  const nextCallsign = rt.next.withCallsign(
    () => {
      throw identify(new Error("boom"), CODE);
    },
    { onError: quiet },
  );
  const nextCallsignOk = rt.next.withCallsign(() => new Response("ok"), { onError: quiet });
  const nextPlainOk = async () => new Response("ok");

  const fakeSpan = { setAttribute: quiet, recordException: quiet, setStatus: quiet };
  const sentry = rt.observability.sentryIntegration();
  const pino = rt.observability.pinoLogFormatter();

  // ---- groups -------------------------------------------------------------------------------
  const groups = [];
  const group = (id, title, note, scenarios) => groups.push({ id, title, note, scenarios });

  group(
    "throw",
    "Creating and throwing an error",
    "The hot path adopters actually pay for: construct, throw, catch.",
    [
      {
        name: "plain: new Error, throw, catch",
        role: "baseline",
        fn(n) {
          for (let i = 0; i < n; i++) {
            try {
              throw new Error("boom");
            } catch (e) {
              keep(e);
            }
          }
        },
      },
      {
        name: "Callsign: identify(new Error), throw, catch",
        role: "callsign",
        fn(n) {
          for (let i = 0; i < n; i++) {
            try {
              throw identify(new Error("boom"), CODE);
            } catch (e) {
              keep(e);
            }
          }
        },
      },
      {
        name: "Callsign (Next.js entry): identify(new Error) with digest, throw, catch",
        role: "callsign",
        fn(n) {
          for (let i = 0; i < n; i++) {
            try {
              throw rt.next.identify(new Error("boom"), CODE);
            } catch (e) {
              keep(e);
            }
          }
        },
      },
      {
        name: "plain: new Error (no throw)",
        role: "baseline",
        fn(n) {
          for (let i = 0; i < n; i++) keep(new Error("boom"));
        },
      },
      {
        name: "Callsign: identify(new Error) (no throw)",
        role: "callsign",
        fn(n) {
          for (let i = 0; i < n; i++) keep(identify(new Error("boom"), CODE));
        },
      },
    ],
  );

  group("read", "Reading a code", "Looking an identifier up on an error you caught.", [
    { name: "getErrorCode (identified)", fn: (n) => { for (let i = 0; i < n; i++) keep(getErrorCode(tagged)); } },
    { name: "getErrorCode (plain error)", fn: (n) => { for (let i = 0; i < n; i++) keep(getErrorCode(plain)); } },
    { name: "isIdentified (identified)", fn: (n) => { for (let i = 0; i < n; i++) keep(isIdentified(tagged)); } },
    { name: "findErrorCode (code on the error itself)", fn: (n) => { for (let i = 0; i < n; i++) keep(findErrorCode(tagged)); } },
    { name: "findErrorCode (code 2 causes deep)", fn: (n) => { for (let i = 0; i < n; i++) keep(findErrorCode(wrapped3)); } },
    { name: "findErrorCode (3-deep chain, no code)", fn: (n) => { for (let i = 0; i < n; i++) keep(findErrorCode(wrapped3Miss)); } },
    { name: "createIncidentId", fn: (n) => { for (let i = 0; i < n; i++) keep(createIncidentId()); } },
  ]);

  group("problem", "RFC 9457 problem responses (/http)", "Building the client-safe JSON body.", [
    {
      name: "plain: new Response(JSON.stringify({...}))",
      role: "baseline",
      fn(n) {
        for (let i = 0; i < n; i++) {
          keep(new Response(JSON.stringify({ title: "Internal Server Error", status: 500 }), { status: 500, headers: { "content-type": "application/problem+json" } }));
        }
      },
    },
    { name: "toProblemDetails", role: "callsign", fn: (n) => { for (let i = 0; i < n; i++) keep(toProblemDetails(tagged)); } },
    { name: "problemResponse(toProblemDetails)", role: "callsign", fn: (n) => { for (let i = 0; i < n; i++) keep(problemResponse(toProblemDetails(tagged))); } },
  ]);

  group(
    "adapters",
    "Framework error handlers",
    "One handled error per operation, with logging silenced. The baseline is the smallest handler that sends a JSON 500.",
    [
      { name: "Express: plain handler", role: "baseline", fn: (n) => { for (let i = 0; i < n; i++) expressPlain(tagged, expressReq, makeRes()); } },
      { name: "Express: callsignErrorHandler", role: "callsign", fn: (n) => { for (let i = 0; i < n; i++) expressCallsign(tagged, expressReq, makeRes(), quiet); } },
      { name: "Hono: plain onError", role: "baseline", fn: (n) => { for (let i = 0; i < n; i++) keep(honoPlain(tagged, honoCtx)); } },
      { name: "Hono: callsignErrorHandler", role: "callsign", fn: (n) => { for (let i = 0; i < n; i++) keep(honoCallsign(tagged, honoCtx)); } },
      { name: "Fastify: plain error handler", role: "baseline", fn: (n) => { for (let i = 0; i < n; i++) keep(fastifyPlain(tagged, fastifyReq, makeReply())); } },
      { name: "Fastify: callsignErrorHandler", role: "callsign", fn: (n) => { for (let i = 0; i < n; i++) keep(fastifyCallsign(tagged, fastifyReq, makeReply())); } },
    ],
  );

  group("next", "Next.js route handlers", "Awaiting a handler: its success path (no error) and its failure path.", [
    { name: "plain handler, success", role: "baseline", fn: async (n) => { for (let i = 0; i < n; i++) keep(await nextPlainOk(webRequest)); }, async: true },
    { name: "withCallsign handler, success", role: "callsign", fn: async (n) => { for (let i = 0; i < n; i++) keep(await nextCallsignOk(webRequest)); }, async: true },
    { name: "plain try/catch, failure", role: "baseline", fn: async (n) => { for (let i = 0; i < n; i++) keep(await nextPlain(webRequest)); }, async: true },
    { name: "withCallsign handler, failure", role: "callsign", fn: async (n) => { for (let i = 0; i < n; i++) keep(await nextCallsign(webRequest)); }, async: true },
    { name: "exposeErrorCode (identified)", fn: (n) => { for (let i = 0; i < n; i++) keep(rt.next.exposeErrorCode(identify(new Error("x"), CODE))); } },
    { name: "readErrorReport (digest from the server)", fn: (n) => { const e = Object.assign(new Error("x"), { digest: `${CODE}:01ARZ3NDEKTSV4RRFFQ69G5FAV` }); for (let i = 0; i < n; i++) keep(rt.nextClient.readErrorReport(e)); } },
    { name: "parseErrorDigest", fn: (n) => { for (let i = 0; i < n; i++) keep(rt.next.parseErrorDigest(`${CODE}:01ARZ3NDEKTSV4RRFFQ69G5FAV`)); } },
  ]);

  group("observability", "Observability helpers", "Work added per captured error. There is no baseline: without Callsign this step does not exist.", [
    { name: "pinoLogFormatter", fn: (n) => { const o = { err: tagged, msg: "x" }; for (let i = 0; i < n; i++) keep(pino(o)); } },
    { name: "errorAttributes", fn: (n) => { for (let i = 0; i < n; i++) keep(rt.observability.errorAttributes(tagged)); } },
    { name: "sentryIntegration().processEvent", fn: (n) => { for (let i = 0; i < n; i++) keep(sentry.processEvent({ tags: {} }, { originalException: tagged })); } },
    { name: "recordSpanError (fake span)", fn: (n) => { for (let i = 0; i < n; i++) keep(rt.observability.recordSpanError(fakeSpan, tagged)); } },
  ]);

  return groups;
}
