import { clock } from "./clock.ts";
import type { Currency } from "./db.ts";
import { identify } from "@resolve-errors/runtime";

export interface Card {
  number: string;
  expMonth: number;
  expYear: number;
}

export interface Charge {
  id: string;
  amountCents: number;
  currency: Currency;
}

/** Simulated card processor client. */
export function chargeCard(amountCents: number, currency: Currency, card: Card, now = new Date(clock.now())): Charge {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw identify(new Error("Charge amount must be a positive integer"), "SHOP-AF7DDA8A");
  }
  // A card is valid through the last day of its expiry month.
  const expiry = new Date(Date.UTC(card.expYear, card.expMonth, 1));
  if (expiry.getTime() <= now.getTime()) {
    throw identify(new Error("Card expired"), "SHOP-CB22776C");
  }
  if (card.number.startsWith("4000")) {
    // The processor's sandbox range: simulates an outage.
    throw identify(new Error("Payment provider unavailable"), "SHOP-3EC0F551");
  }
  return { id: `ch_${card.number.slice(-4)}_${amountCents}`, amountCents, currency };
}

export function refundCharge(capturedCents: number, alreadyRefundedCents: number, amountCents: number): number {
  if (amountCents <= 0 || alreadyRefundedCents + amountCents > capturedCents) {
    throw identify(new Error("Refund exceeds captured amount"), "SHOP-FB2B23A0");
  }
  return alreadyRefundedCents + amountCents;
}
