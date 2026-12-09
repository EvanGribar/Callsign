import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-187E8363");
  throw identify(new Error("Payment provider unavailable"), "APP-6136905E");
}
