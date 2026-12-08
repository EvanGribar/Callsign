/**
 * Hono integration. Dependency-free: it does not import `hono`, so it works on
 * every runtime Hono runs on (Node.js, Bun, Deno, Workers, edge).
 */
import { defaultLog, handleError, type ErrorHandlerOptions, type ErrorInfo } from "./adapter.js";
import { findErrorCode } from "./index.js";
import { problemResponse } from "./http.js";

/** The parts of a Hono context this handler reads. */
export interface HonoContextLike {
  req: { path: string };
}

export type CallsignErrorInfo = ErrorInfo<HonoContextLike>;
export type CallsignErrorHandlerOptions = ErrorHandlerOptions<HonoContextLike>;

/** Hono's `HTTPException` (or any `HTTPResponseError`): carries the response its thrower chose. */
function ownResponse(error: unknown): Response | undefined {
  try {
    const getResponse = (error as { getResponse?: unknown } | null)?.getResponse;
    if (typeof getResponse !== "function") return undefined;
    const response: unknown = getResponse.call(error);
    return typeof Response !== "undefined" && response instanceof Response ? response : undefined;
  } catch {
    return undefined;
  }
}

/**
 * An `app.onError` handler that answers with an RFC 9457 problem response
 * carrying the Callsign identifier and an incident id:
 *
 * ```ts
 * app.onError(callsignErrorHandler());
 * ```
 *
 * An unregistered `HTTPException` keeps the response it was thrown with, as in
 * Hono's default handler, so `throw new HTTPException(401, ...)` is unchanged.
 */
export function callsignErrorHandler(options: CallsignErrorHandlerOptions = {}) {
  return (error: unknown, c: HonoContextLike): Response => {
    if (findErrorCode(error) === undefined) {
      const response = ownResponse(error);
      if (response) return response;
    }
    let path: string | undefined;
    try {
      path = c.req.path;
    } catch {
      path = undefined;
    }
    return problemResponse(handleError(error, c, path, options, defaultLog));
  };
}
