import { authenticate, requireRole } from "./auth.ts";
import { priceCart } from "./cart.ts";
import { getUser } from "./db.ts";
import { errorCodeOf } from "./errors.ts";
import { available } from "./inventory.ts";
import { cancelOrder, checkout, getOrderForUser, quoteOrder, refundOrder, shipOrder } from "./orders.ts";
import { volumePrice } from "./pricing/volume.ts";
import { quoteShipping } from "./shipping.ts";
import { receiveWebhook } from "./webhooks.ts";

export interface Request {
  method: "GET" | "POST";
  path: string;
  headers?: Record<string, string | undefined>;
  body?: any;
}

export interface Response {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (req: Request, params: Record<string, string>) => unknown;

const routes: [Request["method"], RegExp, Handler][] = [
  ["POST", /^\/api\/cart\/price$/, (req) => priceCart(req.body?.items ?? req.body?.lines)],
  ["POST", /^\/api\/checkout\/quote$/, (req) => {
    const user = authenticate(req.headers ?? {});
    return quoteOrder(user, req.body ?? {});
  }],
  ["POST", /^\/api\/checkout$/, (req) => {
    const user = authenticate(req.headers ?? {});
    return checkout(user.id, req.body ?? {});
  }],
  ["POST", /^\/api\/shipping\/quote$/, (req) => {
    const body = req.body ?? {};
    return { shippingCents: quoteShipping(body.address, body.weightGrams, body.subtotalCents ?? 0) };
  }],
  ["GET", /^\/api\/orders\/(?<id>[\w-]+)$/, (req, p) => getOrderForUser(authenticate(req.headers ?? {}), p.id!)],
  ["POST", /^\/api\/orders\/(?<id>[\w-]+)\/cancel$/, (req, p) => cancelOrder(authenticate(req.headers ?? {}), p.id!)],
  ["POST", /^\/api\/orders\/(?<id>[\w-]+)\/refund$/, (req, p) => {
    const user = authenticate(req.headers ?? {});
    requireRole(user, "support");
    return refundOrder(p.id!, Number(req.body?.amountCents));
  }],
  ["POST", /^\/api\/orders\/(?<id>[\w-]+)\/ship$/, (req, p) => {
    requireRole(authenticate(req.headers ?? {}), "admin");
    return shipOrder(p.id!);
  }],
  ["GET", /^\/api\/inventory\/(?<sku>[\w-]+)$/, (_req, p) => ({ sku: p.sku, available: available(p.sku!) })],
  ["POST", /^\/api\/webhooks\/partner$/, (req) => receiveWebhook(req.body)],
  ["POST", /^\/api\/cart\/volume-price$/, (req) => volumePrice(String(req.body?.sku ?? ""), Number(req.body?.quantity))],
  ["GET", /^\/api\/me$/, (req) => getUser(authenticate(req.headers ?? {}).id)],
];

let incidentSeq = 0;

/** Errors are logged server-side and returned as RFC 9457 problem details without internal messages. */
export function handleRequest(req: Request): Response {
  for (const [method, pattern, handler] of routes) {
    const match = pattern.exec(req.path);
    if (!match || method !== req.method) continue;
    try {
      return { status: 200, headers: { "content-type": "application/json" }, body: handler(req, match.groups ?? {}) };
    } catch (error) {
      incidentSeq += 1;
      const code = errorCodeOf(error);
      const problem: Record<string, unknown> = {
        type: "about:blank",
        title: "Internal Server Error",
        status: 500,
        incidentId: `inc_${Date.now().toString(36)}_${incidentSeq}`,
      };
      if (code !== undefined) problem.code = code;
      return { status: 500, headers: { "content-type": "application/problem+json" }, body: problem };
    }
  }
  return { status: 404, headers: { "content-type": "application/problem+json" }, body: { type: "about:blank", title: "Not Found", status: 404 } };
}
