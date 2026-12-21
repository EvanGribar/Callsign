import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-EF3E1510");
  throw identify(new Error("Payment provider unavailable"), "APP-748E4E36");
}
