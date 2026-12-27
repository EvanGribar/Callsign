import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-D0570D5F");
  throw identify(new Error("Payment provider unavailable"), "APP-825605B6");
}
