/** Attaches a public error code (see docs/error-codes.md) to `error` and returns it. */
export function coded<T extends Error>(error: T, code: string): T {
  Object.defineProperty(error, "code", { value: code, enumerable: false, configurable: true, writable: true });
  return error;
}

/** The public error code to report for `error`, if it has one. */
export function errorCodeOf(error: unknown): string | undefined {
  const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  return typeof code === "string" ? code : undefined;
}
