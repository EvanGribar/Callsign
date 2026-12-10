import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-2EF43611");
  throw identify(new Error("Payment provider unavailable"), "APP-BD8F51EE");
}
