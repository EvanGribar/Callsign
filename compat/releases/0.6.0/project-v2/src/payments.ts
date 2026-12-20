import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-804A9D4D");
  throw identify(new Error("Payment provider unavailable"), "APP-4F68F5D8");
}
