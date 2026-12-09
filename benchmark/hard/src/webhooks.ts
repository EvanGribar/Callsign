/** Partner webhooks: carriers, payment processors, warehouses and the tax service post events here. */

import { identify } from "@callsign/runtime";

export interface WebhookEvent {
  type: string;
  payload: any;
}

export const receivedEvents: { type: string; summary: Record<string, unknown> }[] = [];

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ORDER_ID = /^ord_[a-z0-9]+$/i;

function onShipmentDelivered(payload: any) {
  const orderId = String(payload?.orderId ?? "");
  const deliveredAt = String(payload?.deliveredAt ?? "");
  if (!ORDER_ID.test(orderId) || !ISO_UTC.test(deliveredAt)) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-C1E1D8C4");
  }
  return { orderId, deliveredAt };
}

function onShipmentDelayed(payload: any) {
  const orderId = String(payload?.orderId ?? "");
  const newEta = String(payload?.newEta ?? "");
  if (!ORDER_ID.test(orderId) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(newEta)) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-2CBB7D62");
  }
  return { orderId, newEta };
}

function onRefundIssued(payload: any) {
  const orderId = String(payload?.orderId ?? "");
  const amount = Number(payload?.amountCents);
  if (!ORDER_ID.test(orderId) || !Number.isInteger(amount) || amount <= 0) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-0ED08A5C");
  }
  return { orderId, amountCents: amount };
}

const DISPUTE_REASONS = new Set(["duplicate", "fraudulent", "product_not_received", "unrecognized"]);

function onChargeDisputed(payload: any) {
  const chargeId = String(payload?.chargeId ?? "");
  const reason = String(payload?.reason ?? "");
  if (!/^ch_[a-z0-9]+$/i.test(chargeId) || !DISPUTE_REASONS.has(reason)) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-09AC02C1");
  }
  return { chargeId, reason };
}

function onStockAdjusted(payload: any) {
  const sku = String(payload?.sku ?? "").trim().toUpperCase();
  const delta = Number(payload?.delta);
  if (!/^[A-Z]{2,5}-\d{2}$/.test(sku) || !Number.isInteger(delta) || delta === 0) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-6BEEAC49");
  }
  return { sku, delta };
}

const SHIPPING_COUNTRIES = new Set(["US", "CA", "GB", "DE", "FR", "NL"]);

function onAddressChanged(payload: any) {
  const userId = String(payload?.userId ?? "");
  const country = String(payload?.address?.country ?? "").toUpperCase();
  const postalCode = String(payload?.address?.postalCode ?? "").trim();
  if (!/^usr_\w+$/.test(userId) || !SHIPPING_COUNTRIES.has(country) || postalCode === "") {
    throw identify(new Error("Invalid webhook payload"), "SHOP-88C769C7");
  }
  return { userId, country, postalCode };
}

function onCarrierRateUpdated(payload: any) {
  const carrier = String(payload?.carrier ?? "").toLowerCase();
  const perKgCents = Number(payload?.perKgCents);
  if (!/^[a-z][a-z0-9_]*$/.test(carrier) || !Number.isFinite(perKgCents) || perKgCents <= 0) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-7326E3EE");
  }
  return { carrier, perKgCents };
}

function onTaxRuleChanged(payload: any) {
  const region = String(payload?.region ?? "");
  const rate = Number(payload?.rate);
  if (!/^[A-Z]{2}(-[A-Z]{2})?$/.test(region) || !(rate >= 0 && rate < 1)) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-AE51796D");
  }
  return { region, rate };
}

function onCouponRetired(payload: any) {
  const code = String(payload?.code ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9]{4,12}$/.test(code)) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-D0B28844");
  }
  return { code };
}

function onCustomerErased(payload: any) {
  const userId = String(payload?.userId ?? "");
  const requestedAt = Date.parse(String(payload?.requestedAt ?? ""));
  if (!/^usr_\w+$/.test(userId) || Number.isNaN(requestedAt)) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-23D0EC3D");
  }
  return { userId, requestedAt };
}

const HANDLERS: Record<string, (payload: any) => Record<string, unknown>> = {
  "shipment.delivered": onShipmentDelivered,
  "shipment.delayed": onShipmentDelayed,
  "refund.issued": onRefundIssued,
  "charge.disputed": onChargeDisputed,
  "stock.adjusted": onStockAdjusted,
  "address.changed": onAddressChanged,
  "carrier.rate_updated": onCarrierRateUpdated,
  "tax.rule_changed": onTaxRuleChanged,
  "coupon.retired": onCouponRetired,
  "customer.erased": onCustomerErased,
};

export function receiveWebhook(event: WebhookEvent) {
  if (typeof event?.payload !== "object" || event.payload === null) {
    throw identify(new Error("Invalid webhook payload"), "SHOP-957C1EB7");
  }
  const handler = HANDLERS[event.type];
  if (!handler) {
    throw identify(new Error("Unknown webhook type"), "SHOP-32B5B9CA");
  }
  const summary = handler(event.payload);
  receivedEvents.push({ type: event.type, summary });
  return { received: true, type: event.type };
}
