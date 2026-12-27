import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-DFC1669B");
  throw identify(new Error("Payment provider unavailable"), "APP-23F2DB3F");
}
