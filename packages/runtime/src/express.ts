/**
 * Express integration (Express 4 and 5). Dependency-free: it does not import
 * `express` and only uses the Node.js response methods Express builds on.
 */
import { defaultLog, handleError, type ErrorHandlerOptions, type ErrorInfo } from "./adapter.js";
import { PROBLEM_CONTENT_TYPE, stringifyProblem } from "./http.js";

/** The parts of an Express request this handler reads. */
export interface ExpressRequestLike {
  originalUrl?: string;
  url?: string;
}

/** The parts of an Express response this handler writes. */
export interface ExpressResponseLike {
  headersSent: boolean;
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  removeHeader?(name: string): void;
  end(body: string): unknown;
}

export type CallsignErrorInfo = ErrorInfo<ExpressRequestLike>;
export type CallsignErrorHandlerOptions = ErrorHandlerOptions<ExpressRequestLike>;

function pathOf(req: ExpressRequestLike): string | undefined {
  try {
    const url = req.originalUrl ?? req.url;
    if (typeof url !== "string") return undefined;
    const q = url.indexOf("?");
    const h = url.indexOf("#");
    const cut = q === -1 ? h : h === -1 ? q : q < h ? q : h;
    return cut === -1 ? url : url.slice(0, cut);
  } catch {
    return undefined;
  }
}

/**
 * Error-handling middleware that answers with an RFC 9457 problem response
 * carrying the Callsign identifier and an incident id. Register it after your
 * routes:
 *
 * ```ts
 * app.use(callsignErrorHandler());
 * ```
 *
 * When a response has already started, the error is passed on to Express.
 */
export function callsignErrorHandler(options: CallsignErrorHandlerOptions = {}) {
  // Express recognizes error middleware by its four parameters.
  return function callsignErrorMiddleware(
    error: unknown,
    req: ExpressRequestLike,
    res: ExpressResponseLike,
    next: (error?: unknown) => void,
  ): void {
    if (res.headersSent) {
      next(error);
      return;
    }
    const problem = handleError(error, req, pathOf(req), options, defaultLog);
    res.statusCode = problem.status;
    // The route may have prepared headers for a different body before failing.
    res.removeHeader?.("content-length");
    res.removeHeader?.("content-encoding");
    res.removeHeader?.("etag");
    res.setHeader("content-type", PROBLEM_CONTENT_TYPE);
    res.setHeader("cache-control", "no-store");
    res.end(stringifyProblem(problem));
  };
}
