import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-0D28E810");
  throw identify(new Error("Payment provider unavailable"), "APP-75543C3B");
}
