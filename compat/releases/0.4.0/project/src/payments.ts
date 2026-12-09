import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-D60643CD");
  throw identify(new Error("Payment provider unavailable"), "APP-B75E1EBD");
}
