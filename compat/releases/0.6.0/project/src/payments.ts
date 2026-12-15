import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-3F4F9747");
  throw identify(new Error("Payment provider unavailable"), "APP-42EC2EC1");
}
