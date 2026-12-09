import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-61EF8095");
  throw identify(new Error("Payment provider unavailable"), "APP-7AEA0B91");
}
