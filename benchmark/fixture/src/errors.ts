import { findErrorCode } from "@resolve-errors/runtime";

/** The public error code to report for `error`, if it has one. */
export function errorCodeOf(error: unknown): string | undefined {
  return findErrorCode(error);
}
