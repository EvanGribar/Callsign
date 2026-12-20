import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-DFCE41E9");
  throw identify(new Error("Payment provider unavailable"), "APP-0E463E20");
}
