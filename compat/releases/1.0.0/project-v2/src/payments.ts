import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-A71D08F9");
  throw identify(new Error("Payment provider unavailable"), "APP-21D1FA8B");
}
