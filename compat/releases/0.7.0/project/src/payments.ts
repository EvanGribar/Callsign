import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-121FEC4B");
  throw identify(new Error("Payment provider unavailable"), "APP-44BDB97D");
}
