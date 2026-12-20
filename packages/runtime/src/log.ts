const noop = (): void => {};

/** Invoke immediately without delaying the response, even for async loggers. */
export function logSafely(log: () => unknown): void {
  try {
    const result = log();
    if (result !== null && (typeof result === "object" || typeof result === "function")) {
      const then = (result as { then?: unknown }).then;
      if (typeof then === "function") then.call(result, undefined, noop);
    }
  } catch {
    // A failing logger must not turn a handled error into an unhandled one.
  }
}
