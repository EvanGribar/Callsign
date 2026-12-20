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
import { findErrorCode, findIncidentId } from "./index.js";
import { parseErrorDigest, readDigest } from "./next-client.js";

/** The attribute, tag or field name used everywhere: `callsign.code`. */
export const CODE_ATTRIBUTE = "callsign.code";

/** The attribute, tag or field name for an occurrence incident ID: `callsign.incident_id`. */
export const INCIDENT_ID_ATTRIBUTE = "callsign.incident_id";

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
 * `{ "callsign.code"?, "callsign.incident_id"? }` for an error (following
 * `cause` and `AggregateError.errors`, or falling back to a Callsign
 * `error.digest`), or `{}` when neither is present. Spread it into any
 * properties or attributes object, such as PostHog's `captureException`
 * properties or a log record.
 */
export function errorAttributes(error: unknown): { [CODE_ATTRIBUTE]?: string; [INCIDENT_ID_ATTRIBUTE]?: string } {
  const code = resolveErrorCode(error);
  const incidentId = findIncidentId(error);
  const attrs: { [CODE_ATTRIBUTE]?: string; [INCIDENT_ID_ATTRIBUTE]?: string } = {};
  if (code !== undefined) attrs[CODE_ATTRIBUTE] = code;
  if (incidentId !== undefined) attrs[INCIDENT_ID_ATTRIBUTE] = incidentId;
  return attrs;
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
 * `callsign.code` and, when available, `callsign.incident_id`.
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
        const existingCode = event.tags?.[CODE_ATTRIBUTE];
        const hasExistingCode = typeof existingCode === "string" && existingCode.length > 0;
        const code = hasExistingCode ? existingCode : resolveErrorCode(hint?.originalException);

        const existingIncident = event.tags?.[INCIDENT_ID_ATTRIBUTE];
        const hasExistingIncident = typeof existingIncident === "string" && existingIncident.length > 0;
        const incidentId = hasExistingIncident ? undefined : findIncidentId(hint?.originalException);

        if (code !== undefined && !hasExistingCode) {
          event.tags = { ...event.tags, [CODE_ATTRIBUTE]: code };
        }
        if (incidentId !== undefined) {
          event.tags = { ...event.tags, [INCIDENT_ID_ATTRIBUTE]: incidentId };
        }
        if (code !== undefined && options.groupByCode && !(event.fingerprint && event.fingerprint.length > 0)) {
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

/** The parts of an OpenTelemetry `Span` that `callsignSpanProcessor` hooks into. */
export interface SpanProcessorSpanLike {
  setAttribute(key: string, value: string): unknown;
  recordException(exception: string | { message?: string; name?: string; stack?: string }): unknown;
}

/** Structural OpenTelemetry `SpanProcessor` (compatible with `@opentelemetry/sdk-trace-base`). */
export interface SpanProcessorLike {
  onStart(span: SpanProcessorSpanLike, parentContext?: unknown): void;
  onEnding?(span: SpanProcessorSpanLike): void;
  onEnd(span: unknown): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

/** `SpanStatusCode.ERROR` in `@opentelemetry/api`. */
const SPAN_STATUS_ERROR = 2;

function stampSpan(span: SpanProcessorSpanLike, error: unknown): void {
  const code = resolveErrorCode(error);
  const incidentId = findIncidentId(error);
  if (code !== undefined) span.setAttribute(CODE_ATTRIBUTE, code);
  if (incidentId !== undefined) span.setAttribute(INCIDENT_ID_ATTRIBUTE, incidentId);
}

/**
 * Record an error on an OpenTelemetry span: sets `callsign.code` and
 * `callsign.incident_id` attributes (when available), records the exception
 * event and, unless `setStatus: false`, marks the span as failed. Returns the
 * code.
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
  const code = resolveErrorCode(error);
  const incidentId = findIncidentId(error);
  try {
    if (code !== undefined) span.setAttribute(CODE_ATTRIBUTE, code);
    if (incidentId !== undefined) span.setAttribute(INCIDENT_ID_ATTRIBUTE, incidentId);
    span.recordException(
      typeof error === "string" || (error !== null && typeof error === "object") ? (error as never) : String(error),
    );
    if (options.setStatus !== false) span.setStatus({ code: SPAN_STATUS_ERROR });
  } catch {
    // A failing span must not hide the original error.
  }
  return code;
}

/**
 * Dependency-free OpenTelemetry `SpanProcessor` that automatically stamps
 * `callsign.code` and `callsign.incident_id` onto spans whenever
 * `span.recordException(err)` is called, removing the need for per-catch
 * `recordSpanError` wrappers.
 *
 * ```ts
 * new NodeSDK({ spanProcessors: [callsignSpanProcessor(), batchSpanProcessor] });
 * ```
 */
export function callsignSpanProcessor(): SpanProcessorLike {
  const wrappedSpans = new WeakSet<object>();
  const recordedExceptions = new WeakMap<object, unknown>();

  return {
    onStart(span) {
      try {
        if (span === null || (typeof span !== "object" && typeof span !== "function")) return;
        if (wrappedSpans.has(span)) return;
        const originalRecordException = span.recordException;
        if (typeof originalRecordException !== "function" || typeof span.setAttribute !== "function") return;
        wrappedSpans.add(span);
        span.recordException = function recordCallsignException(
          this: unknown,
          ...args: Parameters<SpanProcessorSpanLike["recordException"]>
        ) {
          const exception: unknown = args[0];
          try {
            stampSpan(span, exception);
            recordedExceptions.set(span, exception);
          } catch {
            // Never break exception recording because of Callsign.
          }
          return originalRecordException.apply(this, args);
        };
      } catch {
        // Frozen, sealed or exotic span: leave untouched.
      }
    },
    onEnding(span) {
      try {
        if (span === null || (typeof span !== "object" && typeof span !== "function")) return;
        if (!recordedExceptions.has(span)) return;
        const exception = recordedExceptions.get(span);
        recordedExceptions.delete(span);
        stampSpan(span, exception);
      } catch {
        // Never break span ending because of Callsign.
      }
    },
    onEnd(span) {
      try {
        if (span !== null && (typeof span === "object" || typeof span === "function")) {
          recordedExceptions.delete(span);
        }
      } catch {}
    },
    forceFlush() {
      return Promise.resolve();
    },
    shutdown() {
      return Promise.resolve();
    },
  };
}

// ---------------------------------------------------------------------------
// Pino

/**
 * A Pino `formatters.log` function that adds top-level `callsign.code` and
 * `callsign.incident_id` fields to log lines whose error (under `err`, Pino's
 * default error key) carries them.
 *
 * ```ts
 * const logger = pino({ formatters: { log: pinoLogFormatter() } });
 * logger.error(err, "checkout failed"); // {..., "callsign.code": "APP-8F29C2A1", "callsign.incident_id": "...", "err": {...}}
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
      const err = object[errorKey];
      const code = object[CODE_ATTRIBUTE] === undefined ? resolveErrorCode(err) : undefined;
      const incidentId = object[INCIDENT_ID_ATTRIBUTE] === undefined ? findIncidentId(err) : undefined;
      if (code === undefined && incidentId === undefined) return object;
      return {
        ...object,
        ...(code !== undefined ? { [CODE_ATTRIBUTE]: code } : {}),
        ...(incidentId !== undefined ? { [INCIDENT_ID_ATTRIBUTE]: incidentId } : {}),
      };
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
 * The event gets tags `callsign.code`, `callsign.type: failure-site`, and `callsign.incident_id`
 * when `error` carries an incident ID. If `error` already carries another code, the failure site's
 * code is the one tagged and grouped (with `sentryIntegration`'s `groupByCode`, which honors a
 * code already on the event). Without an `error`, a plain `Error` carrying the code is created so
 * Sentry has a stack trace to show. Does nothing for a value that is not a Callsign code, and
 * never throws. Returns the code that was sent.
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
    const incidentId = findIncidentId(error);
    // `{ captureContext }` is understood by `Sentry` itself and by a `Scope`; a bare `{ tags, level }`
    // hint is only parsed by the top-level function, so a Scope would silently drop it.
    sentry.captureException(exception, {
      captureContext: {
        tags: {
          [CODE_ATTRIBUTE]: code,
          [TYPE_ATTRIBUTE]: "failure-site",
          ...(incidentId !== undefined ? { [INCIDENT_ID_ATTRIBUTE]: incidentId } : {}),
        },
        ...(options.groupByCode ? { fingerprint: ["callsign", code] } : {}),
        ...(options.level ? { level: options.level } : {}),
      },
    });
    return code;
  } catch {
    return undefined;
  }
}
