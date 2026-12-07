/**
 * Next.js App Router integration. Dependency-free: it does not import `next`,
 * so it works with any Next.js version that uses Web `Request`/`Response`
 * route handlers, and adds nothing to client bundles unless imported there.
 */
import { createIncidentId, findErrorCode } from "./index.js";
import { problemResponse, toProblemDetails, type ProblemOptions } from "./http.js";

/** Digest prefixes Next.js uses for control-flow errors (redirect(), notFound(), dynamic bailouts...). */
const NEXT_CONTROL_DIGESTS = new Set([
  "NEXT_REDIRECT",
  "NEXT_HTTP_ERROR_FALLBACK",
  "NEXT_NOT_FOUND",
  "DYNAMIC_SERVER_USAGE",
  "BAILOUT_TO_CLIENT_SIDE_RENDERING",
  "HANGING_PROMISE_REJECTION",
  "NEXT_PRERENDER_INTERRUPTED",
]);

function readDigest(error: unknown): string | undefined {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
  try {
    const digest = (error as { digest?: unknown }).digest;
    return typeof digest === "string" ? digest : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True for errors Next.js throws to control rendering (redirect(), notFound(),
 * forbidden(), dynamic-usage bailouts). These must be re-thrown, not handled.
 * Follows `cause` like Next's own `unstable_rethrow`.
 */
export function isNextControlError(error: unknown, depth = 0): boolean {
  // Never throws: thrown values can be anything, including revoked proxies,
  // whose `instanceof`, property reads and `in` checks all throw.
  try {
    if (depth > 10 || error === null || (typeof error !== "object" && typeof error !== "function")) return false;
    const digest = readDigest(error);
    if (digest !== undefined && NEXT_CONTROL_DIGESTS.has(digest.split(";")[0]!)) return true;
    const cause = Object.prototype.hasOwnProperty.call(error, "cause")
      ? (error as { cause?: unknown }).cause
      : undefined;
    return cause !== undefined && cause !== error && isNextControlError(cause, depth + 1);
  } catch {
    return false;
  }
}

export interface CallsignErrorInfo {
  /** Registered identifier, or undefined for unregistered errors. */
  code: string | undefined;
  incidentId: string;
  request: Request | undefined;
}

export interface WithCallsignOptions {
  /**
   * Called for every handled error, before the response is sent. Use it to log
   * or forward to your existing tooling. Defaults to `console.error`.
   */
  onError?: (error: unknown, info: CallsignErrorInfo) => void;
  /**
   * Called first with each error; throw to let Next.js handle it. Pass Next's
   * `unstable_rethrow` from "next/navigation" for exact parity with your Next.js
   * version. Defaults to re-throwing `isNextControlError` errors.
   */
  rethrow?: (error: unknown) => void;
  /** Customize the problem response, e.g. map known errors to 4xx statuses. */
  problem?: ProblemOptions | ((error: unknown, info: CallsignErrorInfo) => ProblemOptions);
}

function asRequest(value: unknown): Request | undefined {
  try {
    return typeof Request !== "undefined" && value instanceof Request ? value : undefined;
  } catch {
    return undefined;
  }
}

function defaultOnError(error: unknown, info: CallsignErrorInfo): void {
  const ref = `${info.code ?? "unregistered"} incident=${info.incidentId}`;
  console.error(`[callsign] ${ref}`, error);
}

function defaultRethrow(error: unknown): void {
  if (isNextControlError(error)) throw error;
}

/**
 * Wrap a route handler so that thrown errors become RFC 9457 problem
 * responses carrying the Callsign identifier and an incident id.
 *
 * ```ts
 * export const POST = withCallsign(async (request) => { ... });
 * ```
 */
export function withCallsign<Args extends unknown[]>(
  handler: (...args: Args) => Response | Promise<Response>,
  options: WithCallsignOptions = {},
): (...args: Args) => Promise<Response> {
  const onError = options.onError ?? defaultOnError;
  const rethrow = options.rethrow ?? defaultRethrow;
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      rethrow(error);
      const request = asRequest(args[0]);
      const info: CallsignErrorInfo = { code: findErrorCode(error), incidentId: createIncidentId(), request };
      try {
        onError(error, info);
      } catch {
        // A failing logger must not turn a handled error into an unhandled one.
      }
      let custom: ProblemOptions | undefined;
      try {
        custom = typeof options.problem === "function" ? options.problem(error, info) : options.problem;
      } catch {
        // A failing mapper falls back to the generic 500 response.
        custom = undefined;
      }
      let instance: string | undefined;
      try {
        instance = request ? new URL(request.url).pathname : undefined;
      } catch {
        instance = undefined;
      }
      return problemResponse(
        toProblemDetails(error, { instance, ...custom, incidentId: info.incidentId }),
      );
    }
  };
}

const DIGEST_PATTERN = /^([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8})(?::([0-9A-Z]{20}))?$/;

/**
 * Make a registered error's identifier visible to Next.js error boundaries.
 *
 * Next.js replaces server error messages with an opaque `digest` before they
 * reach `error.tsx`, but keeps a digest that is already set. This sets
 * `digest` to `"<code>:<incidentId>"` on registered errors that have none, so
 * `parseErrorDigest(error.digest)` in the boundary can show the reference.
 * Unregistered and Next.js control errors are left untouched.
 */
export function exposeErrorCode<T>(error: T): T {
  if (isNextControlError(error) || readDigest(error) !== undefined) return error;
  const code = findErrorCode(error);
  if (code === undefined) return error;
  try {
    Object.defineProperty(error as object, "digest", {
      value: `${code}:${createIncidentId()}`,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  } catch {
    // Non-extensible: leave as is.
  }
  return error;
}

/**
 * Run a server-side function (data loading in a Server Component, a Server
 * Action body) and expose the identifier of any registered error it throws.
 */
export async function withExposedErrorCode<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw exposeErrorCode(error);
  }
}

/**
 * Parse a digest produced by `exposeErrorCode`. Safe to use in client
 * components (`error.tsx`). Returns null for other digests.
 */
export function parseErrorDigest(digest: string | undefined | null): { code: string; incidentId: string | null } | null {
  if (typeof digest !== "string") return null;
  const m = DIGEST_PATTERN.exec(digest);
  return m ? { code: m[1]!, incidentId: m[2] ?? null } : null;
}

/**
 * Build an `onRequestError` hook for `instrumentation.ts`, which Next.js calls
 * for every server error (route handlers, Server Components, Server Actions,
 * middleware). Logs the Callsign identifier next to Next's digest so an error
 * reference shown to a user can be traced.
 */
export function createOnRequestError(
  log: (entry: {
    code: string | undefined;
    digest: string | undefined;
    path: string | undefined;
    method: string | undefined;
    routeType: string | undefined;
    error: unknown;
  }) => void = (entry) =>
    console.error(
      `[callsign] ${entry.code ?? "unregistered"} digest=${entry.digest ?? "-"} ${entry.method ?? ""} ${entry.path ?? ""}`.trim(),
    ),
) {
  return (
    error: unknown,
    request: { path?: string; method?: string } | undefined,
    context: { routeType?: string } | undefined,
  ): void => {
    if (isNextControlError(error)) return;
    try {
      log({
        code: findErrorCode(error),
        digest: readDigest(error),
        path: request?.path,
        method: request?.method,
        routeType: context?.routeType,
        error,
      });
    } catch {
      // never throw from instrumentation
    }
  };
}
