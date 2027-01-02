import { createServer } from "node:http";
import { PROBLEM_CONTENT_TYPE, toProblemDetails } from "@callsign-dev/runtime/http";
import { sentryIntegration } from "@callsign-dev/runtime/observability";
import * as Sentry from "./local-sentry.js";
import { getOrder } from "./orders.js";
import { PaymentDeclined, charge } from "./payments.js";
import { refund } from "./refunds.js";

// Production monitoring. `sentryIntegration()` tags each event with `callsign.code`.
Sentry.init({
  dsn: process.env.SENTRY_DSN,
  release: process.env.RELEASE,
  environment: "production",
  integrations: [sentryIntegration()],
});

async function readJson(request) {
  let text = "";
  for await (const chunk of request) text += chunk;
  return text ? JSON.parse(text) : {};
}

async function handle(request) {
  const url = new URL(request.url, "http://localhost");
  const order = /^\/orders\/([^/]+)$/.exec(url.pathname);
  if (request.method === "GET" && order) return getOrder(order[1]);
  if (request.method === "POST" && url.pathname === "/checkout") {
    const body = await readJson(request);
    return { ok: true, charge: await charge({ amount: Number(body.amount), card: String(body.card ?? "") }) };
  }
  const refunds = /^\/orders\/([^/]+)\/refund$/.exec(url.pathname);
  if (request.method === "POST" && refunds) return refund(refunds[1]);
  return null;
}

export const server = createServer(async (request, response) => {
  try {
    const result = await handle(request);
    response.writeHead(result ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(result ?? { error: "not found" }));
  } catch (error) {
    await Sentry.captureException(error);
    // The client sees a safe reference only: the code and an incident id, never the message or stack.
    const declined = error instanceof PaymentDeclined;
    const problem = toProblemDetails(error, {
      status: declined ? 402 : 500,
      // 402 has no built-in title, so name it. The instance is the path only, never the query string.
      ...(declined ? { title: "Payment Required" } : {}),
      instance: new URL(request.url, "http://localhost").pathname,
    });
    response.writeHead(problem.status, { "content-type": PROBLEM_CONTENT_TYPE, "cache-control": "no-store" });
    response.end(JSON.stringify(problem));
  }
});

if (process.env.PORT) server.listen(Number(process.env.PORT), "127.0.0.1");
