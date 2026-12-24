import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-4B4E3A3D");
  throw identify(new Error("Payment provider unavailable"), "APP-627CBBA2");
}
