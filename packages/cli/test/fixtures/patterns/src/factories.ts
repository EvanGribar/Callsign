import { invalid, maybeError, notFound } from "./lib/errors";
import createError from "http-errors";

const errors = { gone: () => new Error("gone") };

function paymentFailed(reason: string) {
  return new Error(`Payment failed: ${reason}`);
}

export function charge(amount: number) {
  if (amount < 0) throw invalid("amount"); // site
  if (amount === 0) throw notFound("Price"); // site
  if (amount > 1e6) throw paymentFailed("limit"); // site
  if (amount === 42) throw Error("Called without new"); // site
  if (amount === 7) throw maybeError(true); // ambiguous
  if (amount === 8) throw createError(400); // ambiguous
  if (amount === 9) throw errors.gone(); // site
  if (amount === 10) throw patched.gone(); // ambiguous
  return amount;
}

const patched = { gone: () => new Error("gone") };
patched.gone = () => new Error("replaced");
