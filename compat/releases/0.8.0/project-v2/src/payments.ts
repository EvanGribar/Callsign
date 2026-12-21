import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-4E5AF095");
  throw identify(new Error("Payment provider unavailable"), "APP-1A67023C");
}
