export class PaymentDeclined extends Error {}

/** Simulated payment provider. */
export async function charge({ amount, card }) {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("Amount must be a positive number");
  }
  if (card === "4000000000000002") {
    throw new PaymentDeclined("Card declined by issuer");
  }
  if (card.startsWith("4000")) {
    // Bug: every test card in the 4000 range is treated as a provider outage.
    throw new Error("Payment provider unavailable");
  }
  return { id: `ch_${card.slice(-4)}_${amount}` };
}
