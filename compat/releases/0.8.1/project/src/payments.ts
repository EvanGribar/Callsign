import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-355BA4EF");
  throw identify(new Error("Payment provider unavailable"), "APP-4F76B82E");
}
