/**
 * @callsign/runtime
 *
 * Associates Callsign error identifiers with error objects at runtime.
 * Dependency-free, side-effect free, and safe to ship to browsers, Node.js
 * and edge runtimes.
 *
 * The identifier is stored under a global, non-enumerable symbol, so it:
 * - never changes the error's type, message, stack or cause;
 * - never shows up in JSON.stringify or enumerable property iteration;
 * - is shared across duplicate copies of this package (Symbol.for).
 */

const CODE_KEY: unique symbol = Symbol.for("callsign.code") as never;
const INCIDENT_ID_KEY: unique symbol = Symbol.for("callsign.incident_id") as never;
const DIGEST_INCIDENT_PATTERN = /^([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}):([0-9A-HJKMNP-TV-Z]{20})$/;

function isObjectLike(value: unknown): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

/**
 * Read a non-empty string stored directly on `value` under `key`.
 *
 * Only an own data property counts: inherited values (an object created with
 * an identified error as its prototype) and accessor properties are ignored,
 * so a value is never fabricated. Proxies, revoked proxies and other exotic
 * objects whose traps throw are treated as absent.
 */
function readOwnSymbol(value: unknown, key: symbol): string | undefined {
  if (!isObjectLike(value)) return undefined;
  try {
    const v = Object.getOwnPropertyDescriptor(value, key)?.value;
    if (typeof v === "string" && v) return v;
  } catch {
    // Exotic object (e.g. a Proxy with a throwing trap): treat as absent.
  }
  return undefined;
}

function readOwnCode(value: unknown): string | undefined {
  return readOwnSymbol(value, CODE_KEY);
}

function readOwnIncidentId(value: unknown): string | undefined {
  return readOwnSymbol(value, INCIDENT_ID_KEY);
}

function defineOwnSymbol<T>(error: T, key: symbol, value: string): T {
  if (!isObjectLike(error) || typeof value !== "string" || value.length === 0) return error;
  if (readOwnSymbol(error, key) !== undefined) return error;
  try {
    Object.defineProperty(error, key, {
      value,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // Frozen, sealed, non-extensible or exotic: preserve behavior, skip tagging.
  }
  return error;
}

/**
 * Attach a Callsign identifier to an error and return the same error object.
 *
 * `throw identify(new Error("Payment failed"), "APP-8F29C2A1")` behaves exactly
 * like `throw new Error("Payment failed")`, except that the thrown object now
 * carries its registered identifier.
 *
 * Never throws. Primitives, frozen or non-extensible objects and exotic
 * objects that refuse the property are returned unchanged, as are calls with an
 * empty `code`. An error that
 * already carries an identifier keeps its original one.
 */
export function identify<T>(error: T, code: string): T {
  return defineOwnSymbol(error, CODE_KEY, code);
}

/**
 * Return the identifier attached directly to `error`, or `undefined` when the
 * error was not registered with Callsign. Never fabricates an identifier and
 * never throws.
 */
export function getErrorCode(error: unknown): string | undefined {
  return readOwnCode(error);
}

function findIn(
  cur: unknown,
  left: number,
  seen: Set<unknown>,
  read: (value: unknown) => string | undefined,
): string | undefined {
  if (!(left >= 0) || !isObjectLike(cur) || seen.has(cur)) return undefined;
  seen.add(cur);
  const value = read(cur);
  if (value || !left--) return value;
  try {
    const found = findIn((cur as { cause?: unknown }).cause, left, seen, read);
    if (found) return found;
  } catch {}
  try {
    const errs = (cur as { errors?: unknown }).errors;
    if (Array.isArray(errs)) {
      for (const e of errs) {
        const found = findIn(e, left, seen, read);
        if (found) return found;
      }
    }
  } catch {}
  return undefined;
}

/**
 * Like `getErrorCode`, but also follows `cause` and `AggregateError.errors`
 * (up to `maxDepth` levels). Never throws.
 */
export function findErrorCode(error: unknown, maxDepth = 10): string | undefined {
  return findIn(error, maxDepth, new Set(), readOwnCode);
}

/** True when the error carries a Callsign identifier. */
export function isIdentified(error: unknown): boolean {
  return readOwnCode(error) !== undefined;
}

/**
 * Attach an occurrence incident ID to an error under a non-enumerable global
 * symbol (`Symbol.for("callsign.incident_id")`) and return the same error.
 *
 * Never throws. Primitives, frozen or non-extensible objects and exotic
 * objects are returned unchanged, as are calls with an empty `incidentId`.
 * An error that already carries an incident ID keeps its original one.
 */
export function attachIncidentId<T>(error: T, incidentId: string): T {
  return defineOwnSymbol(error, INCIDENT_ID_KEY, incidentId);
}

/**
 * Return the incident ID attached directly to `error`, or `undefined` when none
 * was attached. Never fabricates an ID and never throws.
 */
export function getIncidentId(error: unknown): string | undefined {
  return readOwnIncidentId(error);
}

/**
 * Like `getIncidentId`, but follows `cause` and `AggregateError.errors` (up to
 * `maxDepth` levels) and falls back to parsing a valid `CODE:INCIDENT` digest
 * when no symbol-attached incident ID is present. Never fabricates an ID and
 * never throws.
 */
export function findIncidentId(error: unknown, maxDepth = 10): string | undefined {
  const own = findIn(error, maxDepth, new Set(), readOwnIncidentId);
  if (own !== undefined) return own;
  const expectedCode = findErrorCode(error, maxDepth);
  return findIn(error, maxDepth, new Set(), (cur) => {
    try {
      const digest = (cur as { digest?: unknown }).digest;
      if (typeof digest !== "string") return undefined;
      const m = DIGEST_INCIDENT_PATTERN.exec(digest);
      if (!m) return undefined;
      if (expectedCode !== undefined && expectedCode !== m[1]) return undefined;
      return m[2];
    } catch {
      return undefined;
    }
  });
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

// One `crypto.getRandomValues` call costs about 0.9 µs whatever its size, so fetch a small pool at
// once and hand out 10 bytes per identifier (about 25 identifiers per call). The bytes are still
// cryptographically random; they are only fetched in batches. State is created on first use, so
// importing only `identify` or `getErrorCode` pulls none of this in.
const POOL_BYTES = 250;
let pool: Uint8Array<ArrayBuffer> | undefined;
let poolOffset = POOL_BYTES;
let chars: number[] | undefined;

/**
 * Create an identifier for one occurrence of an error (an incident), as
 * opposed to the error definition. Callsign does not store incidents; pass the
 * value to your own logging or observability tooling.
 *
 * Format: 10 time characters + 10 random characters (Crockford base32, ULID-like).
 */
export function createIncidentId(now: number = Date.now()): string {
  chars ??= new Array<number>(20);
  // NaN and +/-Infinity would otherwise render as a bogus time prefix.
  let t = Math.max(0, Math.floor(typeof now === "number" && Number.isFinite(now) ? now : Date.now()));
  for (let i = 9; i >= 0; i--) {
    chars[i] = CROCKFORD.charCodeAt(t % 32);
    t = Math.floor(t / 32);
  }
  try {
    if (poolOffset > POOL_BYTES - 10) {
      pool ??= new Uint8Array(POOL_BYTES);
      crypto.getRandomValues(pool);
      poolOffset = 0;
    }
    for (let i = 0; i < 10; i++) chars[10 + i] = CROCKFORD.charCodeAt(pool![poolOffset++]! % 32);
  } catch {
    for (let i = 0; i < 10; i++) chars[10 + i] = CROCKFORD.charCodeAt(Math.floor(Math.random() * 32));
  }
  return String.fromCharCode.apply(null, chars);
}
