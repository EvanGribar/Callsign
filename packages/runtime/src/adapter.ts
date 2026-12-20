/**
 * Shared core of the Express, Hono and Fastify error handlers. Internal: not
 * a package export. Each adapter only reads its framework's request and writes
 * its response; the decision about what a client sees lives here.
 */
import { attachIncidentId, createIncidentId, findErrorCode, findIncidentId } from "./index.js";
import { logSafely } from "./log.js";
import { toProblemDetails, type ProblemDetails, type ProblemOptions } from "./http.js";

export interface ErrorInfo<Req> {
  /** Registered identifier, or undefined for unregistered errors. */
  code: string | undefined;
  incidentId: string;
  /** The framework's request object (Express `req`, Hono `c`, Fastify `request`). */
  request: Req;
}

export interface ErrorHandlerOptions<Req> {
  /**
   * Called for every handled error, before the response is sent. Use it to log
   * or forward to your existing tooling. Defaults to `console.error` with a
   * `[callsign]` prefix (Fastify: `request.log.error`).
   */
  onError?: (error: unknown, info: ErrorInfo<Req>) => void;
  /**
   * Customize the problem response, e.g. map known errors to 4xx statuses or
   * opt in to showing a client-safe `detail`. By default the status comes from
   * the error's `status` or `statusCode` (400 to 599, like the frameworks' own
   * handlers) and is 500 otherwise; the message and stack are never sent.
   */
  problem?: ProblemOptions | ((error: unknown, info: ErrorInfo<Req>) => ProblemOptions);
}

/** `status` or `statusCode` of a thrown value, when it is a 4xx/5xx integer. Never throws. */
export function errorStatus(error: unknown): number | undefined {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
  try {
    for (const key of ["status", "statusCode"] as const) {
      const value = (error as Record<string, unknown>)[key];
      if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) return value;
    }
  } catch {
    // Exotic object: no status.
  }
  return undefined;
}

export function defaultLog(error: unknown, info: { code: string | undefined; incidentId: string }): void {
  console.error(`[callsign] ${info.code ?? "unregistered"} incident=${info.incidentId}`, error);
}

/** Build the client-safe problem for an error. Never throws on user callbacks. */
export function handleError<Req>(
  error: unknown,
  request: Req,
  instance: string | undefined,
  options: ErrorHandlerOptions<Req>,
  log: (error: unknown, info: ErrorInfo<Req>) => void = defaultLog,
): ProblemDetails {
  const incidentId = findIncidentId(error) ?? createIncidentId();
  attachIncidentId(error, incidentId);
  const info: ErrorInfo<Req> = { code: findErrorCode(error), incidentId, request };
  logSafely(() => (options.onError ?? log)(error, info));
  let custom: ProblemOptions | undefined;
  try {
    custom = typeof options.problem === "function" ? options.problem(error, info) : options.problem;
  } catch {
    // A failing mapper falls back to the default response.
    custom = undefined;
  }
  return toProblemDetails(
    error,
    mergeProblemOptions({ status: errorStatus(error), instance }, custom, info.incidentId),
  );
}

/**
 * Layer caller-supplied problem options over the defaults. Keys the caller set
 * to `undefined` do not clobber a default, and `incidentId` (a string, or
 * `false` to omit it) is honored; otherwise the handled incident's id is used.
 */
export function mergeProblemOptions(
  defaults: ProblemOptions,
  custom: ProblemOptions | undefined,
  incidentId: string,
): ProblemOptions {
  const merged: ProblemOptions = { ...defaults };
  if (custom !== null && typeof custom === "object") {
    for (const [key, value] of Object.entries(custom)) {
      if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
    }
  }
  if (merged.incidentId !== false && (typeof merged.incidentId !== "string" || merged.incidentId.length === 0)) {
    merged.incidentId = incidentId;
  }
  return merged;
}
