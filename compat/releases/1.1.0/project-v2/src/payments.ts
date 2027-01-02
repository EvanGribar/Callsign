import { identify } from "@callsign-dev/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-861388DE");
  throw identify(new Error("Payment provider unavailable"), "APP-5D95D6A9");
}
