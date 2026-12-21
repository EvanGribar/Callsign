import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-E868A3D1");
  throw identify(new Error("Payment provider unavailable"), "APP-CC456906");
}
