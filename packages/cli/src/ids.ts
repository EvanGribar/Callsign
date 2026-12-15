import { randomBytes } from "node:crypto";

/** A namespace: 2-10 uppercase letters or digits, starting with a letter. */
export const NAMESPACE_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;
export const CODE_PATTERN = /^([A-Z][A-Z0-9]{1,9})-([0-9A-F]{8})$/;

export function isValidCode(code: string, namespace?: string): boolean {
  const m = CODE_PATTERN.exec(code);
  if (!m) return false;
  return namespace === undefined || m[1] === namespace;
}

export type IdSource = () => string;

/** 8 uppercase hex chars (32 bits) from a CSPRNG. */
export const randomHex: IdSource = () => randomBytes(4).toString("hex").toUpperCase();

/**
 * Mint a new identifier that collides with nothing in `taken`
 * (active, retired, and already-minted codes). Retired codes are never reused.
 */
export function mintCode(namespace: string, taken: Set<string>, source: IdSource = randomHex): string {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const code = `${namespace}-${source()}`;
    if (!taken.has(code)) {
      taken.add(code);
      return code;
    }
  }
  throw new Error("Unable to mint a unique identifier after 1000 attempts");
}
