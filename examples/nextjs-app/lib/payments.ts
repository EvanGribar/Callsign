import { identify } from "@resolve-errors/runtime";

export interface Charge {
  amount: number;
  card: string;
}

export class PaymentDeclined extends Error {}

/** Simulated payment provider. */
export async function processPayment(charge: Charge): Promise<{ id: string }> {
  if (!Number.isFinite(charge.amount) || charge.amount <= 0) {
    throw identify(new Error("Amount must be a positive number"), "SHOP-F8875361");
  }
  if (charge.card === "4000000000000002") {
    throw new PaymentDeclined("Card declined by issuer");
  }
  if (charge.card.startsWith("4000")) {
    // Bug for the demo: test cards in the 4000 range are treated as provider outages.
    throw identify(new Error("Payment provider unavailable"), "SHOP-140FC1D9");
  }
  return { id: `ch_${charge.card.slice(-4)}_${charge.amount}` };
}
