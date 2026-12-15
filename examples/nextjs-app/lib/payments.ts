import { identify } from "@callsign/runtime/next";

export interface Charge {
  amount: number;
  card: string;
  /** Optional JSON metadata, parsed before charging. */
  metadata?: string;
}

export class PaymentDeclined extends Error {}

/** Simulated payment provider. */
export async function processPayment(charge: Charge): Promise<{ id: string }> {
  if (!Number.isFinite(charge.amount) || charge.amount <= 0) {
    throw identify(new Error("Amount must be a positive number"), "SHOP-F8875361");
  }
  // A malformed value makes JSON.parse throw a SyntaxError that Callsign never sees in source.
  const metadata: unknown = charge.metadata ? JSON.parse(charge.metadata) : null;
  if (charge.card === "4000000000000002") {
    throw identify(new PaymentDeclined("Card declined by issuer"), "SHOP-33D3BBEB");
  }
  if (charge.card.startsWith("4000")) {
    // Bug for the demo: test cards in the 4000 range are treated as provider outages.
    throw identify(new Error("Payment provider unavailable"), "SHOP-140FC1D9");
  }
  return { id: `ch_${charge.card.slice(-4)}_${charge.amount}${metadata ? "_meta" : ""}` };
}
