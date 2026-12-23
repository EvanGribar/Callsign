import { identify } from "@callsign/runtime";

export function charge(amount: number) {
  if (amount <= 0) throw identify(new RangeError("Amount must be positive"), "APP-28ECF8BD");
  throw identify(new Error("Payment provider unavailable"), "APP-5D165B28");
}
