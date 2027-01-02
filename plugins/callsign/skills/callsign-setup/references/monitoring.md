# Monitoring

Use this only if the project **already** uses the tool. Do not add a monitoring tool the project
does not use. The helpers come from `@callsign-dev/runtime/observability` and make production errors
carry `callsign.code`:

- Sentry: `sentryIntegration()` in `Sentry.init({ integrations })`.
- OpenTelemetry: `recordSpanError(span, err)` where spans record errors.
- Pino: `pinoLogFormatter()` as Pino's `formatters.log`.
- PostHog: `errorAttributes(err)` as the properties of `captureException`.

All runtime helpers: https://github.com/EvanGribar/Callsign/blob/main/docs/runtime.md
