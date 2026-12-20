// Compile-only check (pnpm typecheck): the structural types accept the real SDK objects.
import type { Integration } from "@sentry/core";
import type { Span } from "@opentelemetry/api";
import type { LoggerOptions } from "pino";
import {
  INCIDENT_ID_ATTRIBUTE,
  callsignSpanProcessor,
  pinoLogFormatter,
  recordSpanError,
  sentryIntegration,
} from "../src/observability.js";
import express from "express";
import { Hono } from "hono";
import Fastify from "fastify";
import { callsignErrorHandler as expressHandler } from "../src/express.js";
import { callsignErrorHandler as honoHandler } from "../src/hono.js";
import { callsignErrorHandler as fastifyHandler } from "../src/fastify.js";

export const integration: Integration = sentryIntegration({ groupByCode: true });
export function record(span: Span, error: unknown): string | undefined {
  return recordSpanError(span, error);
}
export function attachProcessor(span: Span): string {
  const processor = callsignSpanProcessor();
  processor.onStart(span);
  processor.onEnding?.(span);
  processor.onEnd(span);
  return INCIDENT_ID_ATTRIBUTE;
}
export const options: LoggerOptions = { formatters: { log: pinoLogFormatter() } };

// Framework adapters: each handler plugs into the real framework's API.
express().use(expressHandler({ problem: (_error, info) => ({ extensions: { path: info.request.originalUrl } }) }));
new Hono().onError(honoHandler());
Fastify().setErrorHandler(fastifyHandler());

// captureFailure accepts the real Sentry client.
import * as Sentry from "@sentry/core";
import { captureFailure } from "../src/observability.js";
export const reported: string | undefined = captureFailure(Sentry, "APP-1A2B3C4D", new Error("x"), {
  groupByCode: true,
});
