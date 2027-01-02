import { identify } from "@callsign-dev/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-30DC1A98");
  throw identify(new Error("Payment provider unavailable"), "APP-8BBB71E7");
}
