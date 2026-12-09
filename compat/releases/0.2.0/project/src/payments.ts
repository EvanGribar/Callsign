import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-10993C33");
  throw identify(new Error("Payment provider unavailable"), "APP-0BB1D859");
}
