/** Invoke immediately without delaying the response, even for async loggers. */
export async function logSafely(log: () => unknown): Promise<void> {
  try {
    await log();
  } catch {
    // A failing logger must not turn a handled error into an unhandled one.
  }
}
