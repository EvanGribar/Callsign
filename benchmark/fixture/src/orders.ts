import { clock } from "./clock.ts";
import { applyCoupon } from "./coupons.ts";
import { priceCart, type CartItem } from "./cart.ts";
import { getOrderRecord, getUser, nextOrderId, saveOrder, type Order, type User } from "./db.ts";
import { commitShipment, releaseStock, reserveStock } from "./inventory.ts";
import { convertCents, formatMoney } from "./money.ts";
import { sendEmail } from "./notifications.ts";
import { chargeCard, refundCharge, type Card } from "./payments.ts";
import { carrierFor, quoteShipping, type Address } from "./shipping.ts";
import { computeTax } from "./tax.ts";
import { identify } from "@resolve-errors/runtime";

export interface CheckoutRequest {
  items: CartItem[];
  coupon?: string;
  shipping?: Address;
  card: Card;
}

export interface Quote {
  subtotalCents: number;
  discountCents: number;
  taxCents: number;
  shippingCents: number;
  totalCents: number;
  currency: User["currency"];
}

/** Catalog prices are in USD; customers are charged in their own currency. */
export function quoteOrder(user: User, request: Omit<CheckoutRequest, "card">): Quote & { lines: Order["lines"] } {
  const shipping = request.shipping ?? user.defaultAddress;
  if (!shipping) {
    throw identify(new Error("Shipping address required"), "SHOP-7B109D0C");
  }
  const cart = priceCart(request.items);
  const discountUsd = request.coupon ? applyCoupon(request.coupon, cart.subtotalCents) : 0;
  const shippingUsd = quoteShipping(shipping, cart.weightGrams, cart.subtotalCents - discountUsd);
  const currency = user.currency;
  const subtotalCents = convertCents(cart.subtotalCents, "USD", currency);
  const discountCents = convertCents(discountUsd, "USD", currency);
  const shippingCents = convertCents(shippingUsd, "USD", currency);
  const taxCents = computeTax(subtotalCents - discountCents, shipping.region ?? user.region);
  const totalCents = subtotalCents - discountCents + taxCents + shippingCents;
  return { lines: cart.lines, subtotalCents, discountCents, taxCents, shippingCents, totalCents, currency };
}

export function checkout(userId: string, request: CheckoutRequest, now = new Date(clock.now())): Order {
  const user = getUser(userId);
  const quote = quoteOrder(user, request);
  if (quote.totalCents !== quote.subtotalCents - quote.discountCents + quote.taxCents + quote.shippingCents) {
    throw identify(new Error("Order total mismatch"), "SHOP-381550CB");
  }
  reserveStock(quote.lines);
  const charge = chargeCard(quote.totalCents, quote.currency, request.card, now);
  const order: Order = {
    id: nextOrderId(),
    userId: user.id,
    lines: quote.lines,
    subtotalCents: quote.subtotalCents,
    discountCents: quote.discountCents,
    taxCents: quote.taxCents,
    shippingCents: quote.shippingCents,
    totalCents: quote.totalCents,
    currency: quote.currency,
    status: "paid",
    chargeId: charge.id,
    capturedCents: charge.amountCents,
    refundedCents: 0,
    createdAt: now.getTime(),
  };
  saveOrder(order);
  sendEmail(user.email, "order-confirmation", {
    email: user.email,
    orderId: order.id,
    total: formatMoney(order.totalCents, order.currency),
  });
  return order;
}

/** Customers can read their own orders; support and admin staff can read any order. */
export function getOrderForUser(user: User, orderId: string): Order {
  const order = getOrderRecord(orderId);
  if (order.userId !== user.id && user.role === "customer") {
    throw identify(new Error("Order belongs to another user"), "SHOP-F7B86F55");
  }
  return order;
}

export function cancelOrder(user: User, orderId: string): Order {
  const order = getOrderForUser(user, orderId);
  if (order.status !== "paid") {
    throw identify(new Error("Order cannot be cancelled after shipment"), "SHOP-2C87BA84");
  }
  releaseStock(order.lines);
  const refundable = order.capturedCents - order.refundedCents;
  order.refundedCents = refundCharge(order.capturedCents, order.refundedCents, refundable);
  order.status = "cancelled";
  sendEmail(getUser(order.userId).email, "order-cancelled", {
    email: getUser(order.userId).email,
    orderId: order.id,
    refund: formatMoney(refundable, order.currency),
  });
  return order;
}

export function refundOrder(orderId: string, amountCents: number): Order {
  const order = getOrderRecord(orderId);
  order.refundedCents = refundCharge(order.capturedCents, order.refundedCents, amountCents);
  if (order.refundedCents === order.capturedCents) {
    order.status = "refunded";
  }
  return order;
}

export function shipOrder(orderId: string): Order {
  const order = getOrderRecord(orderId);
  if (order.status !== "paid") {
    throw identify(new Error("Only paid orders can be shipped"), "SHOP-90354B63");
  }
  commitShipment(order.lines);
  order.status = "shipped";
  const user = getUser(order.userId);
  const address = user.country;
  sendEmail(user.email, "order-shipped", {
    email: user.email,
    orderId: order.id,
    carrier: carrierFor(address).name,
  });
  return order;
}
