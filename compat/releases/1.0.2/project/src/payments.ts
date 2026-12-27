import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-42A473E2");
  throw identify(new Error("Payment provider unavailable"), "APP-A5A98B24");
}
