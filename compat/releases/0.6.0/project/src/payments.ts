import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-D8C73490");
  throw identify(new Error("Payment provider unavailable"), "APP-C4874C23");
}
