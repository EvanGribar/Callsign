/**
 * Fastify integration. Dependency-free: it does not import `fastify`.
 */
import { handleError, type ErrorHandlerOptions, type ErrorInfo } from "./adapter.js";
import { PROBLEM_CONTENT_TYPE } from "./http.js";

/** The parts of a Fastify request this handler reads. */
export interface FastifyRequestLike {
  url: string;
  log?: { error: (obj: object, msg?: string) => void };
}

/** The parts of a Fastify reply this handler writes. */
export interface FastifyReplyLike {
  code(statusCode: number): FastifyReplyLike;
  header(name: string, value: string): FastifyReplyLike;
  send(payload: string): FastifyReplyLike;
}

export type CallsignErrorInfo = ErrorInfo<FastifyRequestLike>;
export type CallsignErrorHandlerOptions = ErrorHandlerOptions<FastifyRequestLike>;

function log(error: unknown, info: CallsignErrorInfo): void {
  const message = `[callsign] ${info.code ?? "unregistered"} incident=${info.incidentId}`;
  const logger = info.request.log;
  if (logger && typeof logger.error === "function") {
    logger.error({ err: error, "callsign.code": info.code, incidentId: info.incidentId }, message);
  } else {
    console.error(message, error);
  }
}

/**
 * A `setErrorHandler` handler that answers with an RFC 9457 problem response
 * carrying the Callsign identifier and an incident id:
 *
 * ```ts
 * fastify.setErrorHandler(callsignErrorHandler());
 * ```
 *
 * Fastify's own errors keep their status (400 for validation, 404, 413...),
 * but their message is not sent unless you return a `detail` from `problem`.
 */
export function callsignErrorHandler(options: CallsignErrorHandlerOptions = {}) {
  return (error: unknown, request: FastifyRequestLike, reply: FastifyReplyLike): FastifyReplyLike => {
    let path: string | undefined;
    try {
      path = request.url.split(/[?#]/)[0];
    } catch {
      path = undefined;
    }
    const problem = handleError(error, request, path, options, log);
    return reply
      .code(problem.status)
      .header("content-type", PROBLEM_CONTENT_TYPE)
      .header("cache-control", "no-store")
      .send(JSON.stringify(problem));
  };
}
