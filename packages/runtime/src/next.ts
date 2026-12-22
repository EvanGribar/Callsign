/**
 * Next.js App Router integration. Dependency-free: it does not import `next`,
 * so it works with any Next.js version that uses Web `Request`/`Response`
 * route handlers, and adds nothing to client bundles unless imported there.
 */
import {
  attachIncidentId,
  createIncidentId,
  findErrorCode,
  findIncidentId,
  getErrorCode,
  identify as identifyCore,
} from "./index.js";
import { CANONICAL_CODE, parseErrorDigest, readDigest, readErrorReport, type ErrorReport } from "./next-client.js";
import { defaultLog, errorStatus, mergeProblemOptions } from "./adapter.js";
import { problemResponse, toProblemDetails, type ProblemOptions } from "./http.js";
import { logSafely } from "./log.js";

export { parseErrorDigest, readErrorReport, type ErrorReport };

/** Digest prefixes Next.js uses for control-flow errors (redirect(), notFound(), dynamic bailouts...). */
const NEXT_CONTROL_DIGESTS = new Set([
  "NEXT_REDIRECT",
  "NEXT_HTTP_ERROR_FALLBACK",
  "NEXT_NOT_FOUND",
  "DYNAMIC_SERVER_USAGE",
  "BAILOUT_TO_CLIENT_SIDE_RENDERING",
  "HANGING_PROMISE_REJECTION",
  "NEXT_PRERENDER_INTERRUPTED",
  // Next.js 16.5+
  "CLIENT_HOOK_DYNAMIC",
  "INSTANT_VALIDATION_ERROR",
]);

const NEXT_STATIC_GEN_BAILOUT_CODE = "NEXT_STATIC_GEN_BAILOUT";
const REACT_POSTPONE_TYPEOF = Symbol.for("react.postpone");

function readProperty(target: unknown, key: string): unknown {
  try {
    return (target as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * True for errors Next.js throws to control rendering (redirect(), notFound(),
 * forbidden(), dynamic-usage/static-generation bailouts, React postpone signals).
 * These must be re-thrown, not handled. Follows `cause` like Next's own `unstable_rethrow`.
 */
export function isNextControlError(error: unknown): boolean {
  // Never throws: thrown values can be anything, including revoked proxies,
  // whose `instanceof`, property reads and `in` checks all throw.
  try {
    let seen: Set<unknown> | undefined;
    let prev: unknown;
    let current: unknown = error;
    for (let depth = 0; depth <= 10; depth++) {
      if (current === null || (typeof current !== "object" && typeof current !== "function")) return false;
      if (depth === 1) {
        if (current === error) return false;
        prev = current;
      } else if (depth >= 2) {
        if (seen === undefined) seen = new Set([error, prev]);
        if (seen.has(current)) return false;
        seen.add(current);
      }
      const digest = readDigest(current);
      if (digest !== undefined) {
        const semi = digest.indexOf(";");
        if (NEXT_CONTROL_DIGESTS.has(semi === -1 ? digest : digest.slice(0, semi))) return true;
      }
      if (readProperty(current, "code") === NEXT_STATIC_GEN_BAILOUT_CODE) return true;
      if (readProperty(current, "$$typeof") === REACT_POSTPONE_TYPEOF) return true;
      // Own or inherited (a prototype getter), like Next's own `unstable_rethrow`.
      current = (current as { cause?: unknown }).cause;
    }
    return false;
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
  /**
   * Customize the problem response, e.g. map known errors to 4xx statuses or
   * opt in to showing a client-safe `detail`. By default the status comes from
   * the error's `status` or `statusCode` (400 to 599) and is 500 otherwise;
   * the message and stack are never sent.
   */
  problem?: ProblemOptions | ((error: unknown, info: CallsignErrorInfo) => ProblemOptions);
}

function asRequest(value: unknown): Request | undefined {
  try {
    return typeof Request !== "undefined" && value instanceof Request ? value : undefined;
  } catch {
    return undefined;
  }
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
  const onError = options.onError ?? defaultLog;
  const rethrow = options.rethrow ?? defaultRethrow;
  return async (...args: Args) => {
    try {
      return await handler(...args);
    } catch (error) {
      rethrow(error);
      const request = asRequest(args[0]);
      const code = findErrorCode(error);
      const incidentId = findIncidentId(error) ?? createIncidentId();
      attachIncidentId(error, incidentId);
      const info: CallsignErrorInfo = { code, incidentId, request };
      logSafely(() => onError(error, info));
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
        toProblemDetails(error, mergeProblemOptions({ status: errorStatus(error), instance }, custom, info.incidentId)),
      );
    }
  };
}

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
  if (isNextControlError(error)) return error;
  attachDigest(error, findErrorCode);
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
 * Build an `onRequestError` hook for `instrumentation.ts`, which Next.js calls
 * for every server error (route handlers, Server Components, Server Actions,
 * middleware). Logs the Callsign identifier and incident id (falling back to
 * Next's digest for non-Callsign hashes) alongside the error object so an
 * incident shown to a user can be traced.
 */
export function createOnRequestError(
  log: (entry: {
    code: string | undefined;
    incidentId: string | undefined;
    digest: string | undefined;
    path: string | undefined;
    method: string | undefined;
    routeType: string | undefined;
    error: unknown;
  }) => void = (entry) => {
    const ref = entry.incidentId ? `incident=${entry.incidentId}` : `digest=${entry.digest ?? "-"}`;
    console.error(
      `[callsign] ${entry.code ?? "unregistered"} ${ref} ${entry.method ?? ""} ${entry.path ?? ""}`.trim(),
      entry.error,
    );
  },
) {
  return (
    error: unknown,
    request: { path?: string; method?: string } | undefined,
    context: { routeType?: string } | undefined,
  ): void => {
    if (isNextControlError(error)) return;
    logSafely(() => {
      const code = findErrorCode(error);
      const digest = readDigest(error);
      const incidentId = findIncidentId(error);
      if (incidentId !== undefined) attachIncidentId(error, incidentId);
      return log({
        code,
        incidentId,
        digest,
        path: request?.path,
        method: request?.method,
        routeType: context?.routeType,
        error,
      });
    });
  };
}

/**
 * `identify()` for Next.js projects: the same as the core `identify`, plus a `digest`.
 *
 * Next.js keeps a digest that is already set on an error and sends it to `error.tsx` and the default
 * error page, while it replaces the message with a generic one in production. So a coded error
 * thrown anywhere on the server reaches the page as `CODE:INCIDENT` without wrapping the caller.
 *
 * - The code is the stable one; the incident id is new for each error object (one per `identify` call).
 * - It is a plain data property, like the one Next.js sets itself, so it behaves the same everywhere:
 *   it is printed in Next.js's own error log line, it is the same on every read, and it is a string.
 *   (A lazy getter was measured and rejected: it costs more per throw than creating the id, and
 *   Node prints a getter as `[Getter/Setter]`, so the log line would not show the reference.)
 * - An error that already has a `digest` (Next.js control flow, another library, a getter) is left
 *   alone: the check does not read it.
 * - The error's type, message, stack and cause do not change.
 * - Frozen, non-extensible and exotic objects are returned as `identify` returns them. Never throws.
 */
export function identify<T>(error: T, code: string): T {
  const result = identifyCore(error, code);
  attachDigest(result, getErrorCode);
  return result;
}

function attachDigest(error: unknown, resolveCode: (error: unknown) => string | undefined): void {
  try {
    if (error === null || (typeof error !== "object" && typeof error !== "function")) return;
    // Own or inherited, data or accessor: an existing digest is never touched or even read.
    if ("digest" in (error as object)) return;
    const code = resolveCode(error);
    // Only a canonical Callsign code goes into a digest the user may see; anything else gets none.
    if (code === undefined || !CANONICAL_CODE.test(code)) return;
    const incidentId = findIncidentId(error) ?? createIncidentId();
    attachIncidentId(error, incidentId);
    Object.defineProperty(error, "digest", { value: `${code}:${incidentId}`, writable: true, enumerable: true, configurable: true });
  } catch {
    // Frozen, sealed, a throwing Proxy trap: leave the error as it is.
  }
}
