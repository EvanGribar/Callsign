import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-23C474BE");
  throw identify(new Error("Payment provider unavailable"), "APP-93A9BD13");
}
