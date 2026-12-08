// Compile-only check (pnpm typecheck): the structural types accept the real SDK objects.
import type { Integration } from "@sentry/core";
import type { Span } from "@opentelemetry/api";
import type { LoggerOptions } from "pino";
import { pinoLogFormatter, recordSpanError, sentryIntegration } from "../src/observability.js";

export const integration: Integration = sentryIntegration({ groupByCode: true });
export function record(span: Span, error: unknown): string | undefined {
  return recordSpanError(span, error);
}
export const options: LoggerOptions = { formatters: { log: pinoLogFormatter() } };
