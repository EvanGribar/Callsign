import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-BAA89AC1");
  throw identify(new Error("Payment provider unavailable"), "APP-FED7EEB1");
}
