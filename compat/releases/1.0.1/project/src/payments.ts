import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-41F3F583");
  throw identify(new Error("Payment provider unavailable"), "APP-9C9F0C00");
}
