import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-EAFA2CF5");
  throw identify(new Error("Payment provider unavailable"), "APP-5FEBA819");
}
