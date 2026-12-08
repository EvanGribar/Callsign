import { notFound } from "./lib/errors";

export function rethrow(fn: () => void) {
  try {
    fn();
  } catch (err) {
    throw err;
  }
}

export function notThrown() {
  const e = notFound("x");
  return e;
}

export function shadowed(Promise: { reject(e: unknown): void }) {
  Promise.reject(new Error("not the global Promise"));
}

export function notAnExecutor(reject: (e: unknown) => void) {
  reject(new Error("not a Promise executor"));
}
