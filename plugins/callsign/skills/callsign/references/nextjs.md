# Next.js error pages

In production Next.js shows an error page only a digest, not the message. A server error carries its code to `error.tsx`, `global-error.tsx` and Next.js's default page only if it was thrown with `identify` from `@callsign/runtime/next` (`generate` writes that import when `next` is a dependency; changing an existing import by hand changes no code).

To show it, read `readErrorReport(error)` from `@callsign/runtime/next/client`: `code` and `reference` are `null` when there are none, and you never fill one in yourself. Keep the page's own design; add only the code and reference. Wrap an entry point in `withExposedErrorCode` only when a coded error is re-thrown inside another error. Needs a Callsign release newer than 0.5.0. See the [runtime guide](https://github.com/EvanGribar/Callsign/blob/main/docs/runtime.md).
