/**
 * The browser-safe part of the Next.js helpers: reading a code and a reference from an error that
 * reached an `error.tsx` or `global-error.tsx`. It imports only the small core (no Response, no
 * server code), so it adds almost nothing to a client bundle.
 */
import { findErrorCode } from "./index.js";

/** The canonical form of a Callsign code, the only kind that is ever put in a digest. */
export const CANONICAL_CODE = /^[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}$/;
const DIGEST_PATTERN = /^([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8})(?::([0-9A-HJKMNP-TV-Z]{20}))?$/;

/** The error's `digest` when it is a string, else undefined. Never throws. */
export function readDigest(error: unknown): string | undefined {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return undefined;
  try {
    const digest = (error as { digest?: unknown }).digest;
    return typeof digest === "string" ? digest : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Parse a digest made by `identify` from `@callsign/runtime/next` (or `exposeErrorCode`):
 * `CODE:INCIDENT`. Returns null for every other digest, such as Next.js's own hash.
 */
export function parseErrorDigest(
  digest: string | undefined | null,
): { code: string; incidentId: string | null } | null {
  if (typeof digest !== "string") return null;
  const m = DIGEST_PATTERN.exec(digest);
  return m ? { code: m[1]!, incidentId: m[2] ?? null } : null;
}

export interface ErrorReport {
  /** The stable code of the failure, or null when the error is not one Callsign identified. Never made up. */
  code: string | null;
  /** The id of this occurrence, or null. Different every time the failure happens; not the code. */
  incidentId: string | null;
  /**
   * @deprecated Use `incidentId` instead. Kept as an alias with the same value for backward compatibility.
   */
  reference: string | null;
  /**
   * The error's `digest` when it is not a `CODE:INCIDENT` one, else null. Usually Next.js's own hash
   * (for finding the error in server logs), but it is only "a string some code put there": another
   * library, or the application, may have set it. It is not validated or sanitized. Do not show it
   * unless you are sure of where it comes from.
   */
  digest: string | null;
}

/**
 * What an error boundary may show about an error: the code, the occurrence incident id, and Next.js's
 * own digest when there is no code. Reads the code from the error itself (errors thrown in the
 * browser keep it) or from the digest (errors from the server). Never throws and never
 * invents a code. It returns data only: what to render is up to the application.
 */
export function readErrorReport(error: unknown): ErrorReport {
  let own: string | undefined;
  try {
    own = findErrorCode(error);
  } catch {
    own = undefined;
  }
  const digest = readDigest(error);
  const parsed = parseErrorDigest(digest);
  if (parsed === null) {
    return {
      code: own !== undefined && CANONICAL_CODE.test(own) ? own : null,
      incidentId: null,
      reference: null,
      digest: digest ?? null,
    };
  }
  // The error object's own code and the digest's code must be the same failure. If they are not
  // (a wrapper built its digest from a different code), the incident id is not paired with either:
  // an occurrence id is never shown next to a code it does not belong to.
  if (own !== undefined && own !== parsed.code) {
    return {
      code: CANONICAL_CODE.test(own) ? own : null,
      incidentId: null,
      reference: null,
      digest: null,
    };
  }
  return { code: parsed.code, incidentId: parsed.incidentId, reference: parsed.incidentId, digest: null };
}
