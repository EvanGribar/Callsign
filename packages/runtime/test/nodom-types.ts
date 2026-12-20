// Compile-only check (pnpm typecheck): @callsign/runtime compiles cleanly in pure-Node
// TypeScript projects with lib: ["ES2022"], types: ["node"], and skipLibCheck: false.
import { problemResponse, toProblemDetails, type ProblemHeadersInit } from "../src/http.js";
import { callsignErrorHandler as expressHandler } from "../src/express.js";
import { callsignErrorHandler as fastifyHandler } from "../src/fastify.js";
import { callsignErrorHandler as honoHandler } from "../src/hono.js";
import { withCallsign } from "../src/next.js";

const recordHeaders: ProblemHeadersInit = { "x-request-id": "req-1" };
const tupleHeaders: ProblemHeadersInit = [
  ["x-a", "1"],
  ["x-a", "2"],
];
const iterableHeaders: ProblemHeadersInit = new Map([["x-map", "val"]]);
const headersInstance: ProblemHeadersInit = new Headers({ "retry-after": "5" });

const problem = toProblemDetails(new Error("boom"));

export const r1: Response = problemResponse(problem, { headers: recordHeaders });
export const r2: Response = problemResponse(problem, { headers: tupleHeaders });
export const r3: Response = problemResponse(problem, { headers: iterableHeaders });
export const r4: Response = problemResponse(problem, { headers: headersInstance });

export const expressMiddleware = expressHandler();
export const fastifyMiddleware = fastifyHandler();
export const honoMiddleware = honoHandler();
export const nextRoute = withCallsign(async () => new Response("ok"));
