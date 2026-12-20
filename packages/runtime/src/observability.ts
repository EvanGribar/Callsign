/**
 * Observability integrations: put the Callsign code of a captured error into
 * Sentry events, OpenTelemetry spans, Pino logs and PostHog exceptions, so a
 * production report leads straight back to the source with `callsign inspect`.
 *
 * Dependency-free: nothing here imports a vendor SDK. Each helper takes the
 * SDK's own object (a span, an event) or plugs into a documented hook, and
 * uses structural types, so it works with any SDK version that has that hook.
 * Every helper never throws and never invents a code.
 */
import { findErrorCode } from "./index.js";
import { parseErrorDigest, readDigest } from "./next-client.js";

/** The attribute, tag or field name used everywhere: `callsign.code`. */
export const CODE_ATTRIBUTE = "callsign.code";

function resolveErrorCode(error: unknown, maxDepth = 10): string | undefined {
  const own = findErrorCode(error, maxDepth);
  if (own !== undefined) return own;
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (
    let depth = 0;
    depth <= maxDepth && current !== null && (typeof current === "object" || typeof current === "function");
    depth++
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    const parsed = parseErrorDigest(readDigest(current));
    if (parsed !== null) return parsed.code;
    try {
      current = (current as { cause?: unknown }).cause;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * `{ "callsign.code": code }` for a registered error (following `cause`, or
 * falling back to a Callsign `error.digest`), or `{}` otherwise. Spread it into
 * any properties or attributes object, such as PostHog's `captureException`
 * properties or a log record.
 */
export function errorAttributes(error: unknown): { [CODE_ATTRIBUTE]?: string } {
  const code = resolveErrorCode(error);
  return code === undefined ? {} : { [CODE_ATTRIBUTE]: code };
}

// ---------------------------------------------------------------------------
// Sentry

/** The parts of a Sentry event this integration reads and writes. */
export interface SentryEventLike {
  tags?: { [key: string]: unknown };
  fingerprint?: string[];
}

export interface SentryIntegrationOptions {
  /**
   * Group Sentry issues by Callsign code (`fingerprint: ["callsign", code]`),
   * so each registered error site becomes exactly one issue. Off by default,
   * because it changes how existing issues are grouped. An event that already
   * has a fingerprint keeps it.
   */
  groupByCode?: boolean;
}

/**
 * A Sentry integration (SDK v8 and later) that tags every captured error with
 * `callsign.code`.
 *
 * ```ts
 * Sentry.init({ dsn, integrations: [sentryIntegration()] });
 * ```
 */
export function sentryIntegration(options: SentryIntegrationOptions = {}): {
  name: string;
  processEvent<E extends SentryEventLike>(event: E, hint?: { originalException?: unknown }): E;
} {
  return {
    name: "Callsign",
    processEvent(event, hint) {
      try {
        // A code already on the event (set by `captureFailure`, or by the app) wins over the
        // exception's own, so the tag and the grouping always name the same code.
        const existing = event.tags?.[CODE_ATTRIBUTE];
        const code =
          typeof existing === "string" && existing.length > 0 ? existing : resolveErrorCode(hint?.originalException);
        if (code === undefined) return event;
        if (typeof existing !== "string" || existing.length === 0)
          event.tags = { ...event.tags, [CODE_ATTRIBUTE]: code };
        if (options.groupByCode && !(event.fingerprint && event.fingerprint.length > 0)) {
          event.fingerprint = ["callsign", code];
        }
      } catch {
        // Never drop or break an event because of Callsign.
      }
      return event;
    },
  };
}

// ---------------------------------------------------------------------------
// OpenTelemetry

/** The parts of an OpenTelemetry `Span` this helper uses. */
export interface SpanLike {
  setAttribute(key: string, value: string): unknown;
  recordException(exception: string | { message?: string; name?: string; stack?: string }): unknown;
  setStatus(status: { code: number; message?: string }): unknown;
}

/** `SpanStatusCode.ERROR` in `@opentelemetry/api`. */
const SPAN_STATUS_ERROR = 2;

/**
 * Record an error on an OpenTelemetry span: sets the `callsign.code`
 * attribute (when the error is registered), records the exception event and,
 * unless `setStatus: false`, marks the span as failed. Returns the code.
 *
 * ```ts
 * catch (err) { recordSpanError(span, err); throw err; }
 * ```
 */
export function recordSpanError(
  span: SpanLike,
  error: unknown,
  options: { setStatus?: boolean } = {},
): string | undefined {
  const code = findErrorCode(error);
  try {
    if (code !== undefined) span.setAttribute(CODE_ATTRIBUTE, code);
    span.recordException(
      typeof error === "string" || (error !== null && typeof error === "object") ? (error as never) : String(error),
    );
    if (options.setStatus !== false) span.setStatus({ code: SPAN_STATUS_ERROR });
  } catch {
    // A failing span must not hide the original error.
  }
  return code;
}

// ---------------------------------------------------------------------------
// Pino

/**
 * A Pino `formatters.log` function that adds a top-level `callsign.code`
 * field to log lines whose error (under `err`, Pino's default error key)
 * is registered.
 *
 * ```ts
 * const logger = pino({ formatters: { log: pinoLogFormatter() } });
 * logger.error(err, "checkout failed"); // {..., "callsign.code": "APP-8F29C2A1", "err": {...}}
 * ```
 *
 * Pass `errorKey` if you configured Pino with a different one.
 */
export function pinoLogFormatter(
  options: { errorKey?: string } = {},
): (object: Record<string, unknown>) => Record<string, unknown> {
  const errorKey = options.errorKey ?? "err";
  return (object) => {
    try {
      if (object[CODE_ATTRIBUTE] !== undefined) return object;
      const code = findErrorCode(object[errorKey]);
      return code === undefined ? object : { ...object, [CODE_ATTRIBUTE]: code };
    } catch {
      return object;
    }
  };
}

// ---------------------------------------------------------------------------
// Failure sites (explicit `// callsign:failure` marks)

/** The tag that tells a marked failure site apart from a thrown error: `callsign.type`. */
export const TYPE_ATTRIBUTE = "callsign.type";

/** The part of a Sentry client (`Sentry` itself, or a `Hub`/`Scope`-like object) `captureFailure` calls. */
export interface SentryCaptureLike {
  captureException(
    exception: unknown,
    hint?: {
      captureContext?: {
        tags?: { [key: string]: string };
        fingerprint?: string[];
        level?: "error" | "warning" | "info";
      };
    },
  ): unknown;
}

export interface CaptureFailureOptions {
  /** Group by code like `sentryIntegration({ groupByCode: true })`. Off by default. */
  groupByCode?: boolean;
  /** Sentry level for this report. Default is Sentry's own (`error`). */
  level?: "error" | "warning" | "info";
}

const CODE_SHAPE = /^[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}$/;

/**
 * Report a marked failure site to Sentry with its code, for failures that do not throw.
 * Use the code `callsign generate` wrote into the `// callsign:failure` comment.
 *
 * ```ts
 * } catch (err) {
 *   // callsign:failure APP-1A2B3C4D Invoice sync could not reach Stripe
 *   captureFailure(Sentry, "APP-1A2B3C4D", err);
 *   return [];
 * }
 * ```
 *
 * The event gets tags `callsign.code` and `callsign.type: failure-site`. If `error` already carries
 * another code, the failure site's code is the one tagged and grouped (with `sentryIntegration`'s
 * `groupByCode`, which honors a code already on the event). Without an `error`, a
 * plain `Error` carrying the code is created so Sentry has a stack trace to show. Does nothing
 * for a value that is not a Callsign code, and never throws. Returns the code that was sent.
 */
export function captureFailure(
  sentry: SentryCaptureLike,
  code: string,
  error?: unknown,
  options: CaptureFailureOptions = {},
): string | undefined {
  if (typeof code !== "string" || !CODE_SHAPE.test(code)) return undefined;
  try {
    const exception = error === undefined ? new Error(`Failure site ${code}`) : error;
    // `{ captureContext }` is understood by `Sentry` itself and by a `Scope`; a bare `{ tags, level }`
    // hint is only parsed by the top-level function, so a Scope would silently drop it.
    sentry.captureException(exception, {
      captureContext: {
        tags: { [CODE_ATTRIBUTE]: code, [TYPE_ATTRIBUTE]: "failure-site" },
        ...(options.groupByCode ? { fingerprint: ["callsign", code] } : {}),
        ...(options.level ? { level: options.level } : {}),
      },
    });
    return code;
  } catch {
    return undefined;
  }
}
