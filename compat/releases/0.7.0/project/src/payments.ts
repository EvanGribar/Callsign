import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-64761832");
  throw identify(new Error("Payment provider unavailable"), "APP-E4021E27");
}
