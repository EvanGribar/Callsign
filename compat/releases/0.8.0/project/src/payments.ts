import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-E7E86D75");
  throw identify(new Error("Payment provider unavailable"), "APP-377335D9");
}
