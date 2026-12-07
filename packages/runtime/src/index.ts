/**
 * @resolve-errors/runtime
 *
 * Associates Resolve error identifiers with error objects at runtime.
 * Dependency-free, side-effect free, and safe to ship to browsers, Node.js
 * and edge runtimes.
 *
 * The identifier is stored under a global, non-enumerable symbol, so it:
 * - never changes the error's type, message, stack or cause;
 * - never shows up in JSON.stringify or enumerable property iteration;
 * - is shared across duplicate copies of this package (Symbol.for).
 */

const CODE_KEY: unique symbol = Symbol.for("resolve.errors.code") as never;

type Identified = { [CODE_KEY]?: string };

/**
 * Attach a Resolve identifier to an error and return the same error object.
 *
 * `throw identify(new Error("Payment failed"), "APP-8F29C2A1")` behaves exactly
 * like `throw new Error("Payment failed")`, except that the thrown object now
 * carries its registered identifier.
 *
 * Non-object values are returned unchanged. An error that already carries an
 * identifier keeps its original one.
 */
export function identify<T>(error: T, code: string): T {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return error;
  }
  const target = error as unknown as Identified;
  if (typeof target[CODE_KEY] === "string") {
    return error;
  }
  try {
    Object.defineProperty(target, CODE_KEY, {
      value: code,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // Frozen or exotic objects: preserve behavior, skip tagging.
  }
  return error;
}

/**
 * Return the identifier attached directly to `error`, or `undefined` when the
 * error was not registered with Resolve. Never fabricates an identifier.
 */
export function getErrorCode(error: unknown): string | undefined {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) {
    return undefined;
  }
  const code = (error as Identified)[CODE_KEY];
  return typeof code === "string" ? code : undefined;
}

/**
 * Like `getErrorCode`, but also follows the `cause` chain (up to `maxDepth`
 * levels). Useful at boundaries where registered errors get wrapped.
 */
export function findErrorCode(error: unknown, maxDepth = 10): string | undefined {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth <= maxDepth && current != null; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    const code = getErrorCode(current);
    if (code !== undefined) return code;
    current =
      typeof current === "object" || typeof current === "function"
        ? (current as { cause?: unknown }).cause
        : undefined;
  }
  return undefined;
}

/** True when the error carries a Resolve identifier. */
export function isIdentified(error: unknown): boolean {
  return getErrorCode(error) !== undefined;
}

declare const crypto: { getRandomValues<T extends Uint8Array>(array: T): T } | undefined;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Create an identifier for one occurrence of an error (an incident), as
 * opposed to the error definition. Resolve does not store incidents; pass the
 * value to your own logging or observability tooling.
 *
 * Format: 10 time characters + 10 random characters (Crockford base32, ULID-like).
 */
export function createIncidentId(now: number = Date.now()): string {
  let time = "";
  let t = Math.max(0, Math.floor(now));
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const bytes = new Uint8Array(10);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let rand = "";
  for (const b of bytes) rand += CROCKFORD[b % 32];
  return time + rand;
}
