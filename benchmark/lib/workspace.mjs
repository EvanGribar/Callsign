// Shared pieces for the benchmarks that start from the shop-service fixture (benchmark/fixture).
//
// The fixture is stored in Callsign form: every supported throw is wrapped as
// `identify(new X("message"), "SHOP-XXXXXXXX")`. The maintenance benchmark derives its
// hand-maintained ("manual") form from it mechanically.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BENCH_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const REPO_ROOT = dirname(BENCH_DIR);
export const FIXTURE_DIR = join(BENCH_DIR, "fixture");

const IDENTIFY_CALL = /identify\((new [A-Za-z]+\("([^"\\]*)"\)), "([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8})"\)/g;
const IDENTIFY_IMPORT = 'import { identify } from "@callsign/runtime";\n';

export function loadConventionalCodes() {
  const codes = JSON.parse(readFileSync(join(BENCH_DIR, "variants/conventional-codes.json"), "utf8"));
  delete codes.$comment;
  return codes;
}

/**
 * Hand-written unique code for group B2, derived from the message: "Order not found" -> ORDER_NOT_FOUND.
 * When several locations share a message, a person writing unique codes would add the function name:
 * "Invalid webhook payload" in onRefundIssued -> INVALID_WEBHOOK_PAYLOAD_ON_REFUND_ISSUED.
 */
export function uniqueConventionalCode(message, symbol) {
  const screaming = (text) =>
    text
      .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
  return screaming(message) + (symbol ? "_" + screaming(symbol) : "");
}

/** Rewrites Callsign-form source into group A or B form. */
export function transformSource(source, group, dupMessages = new Set(), errorsModule = "./errors.ts") {
  if (group === "C") return source;
  const codes = group === "B" ? loadConventionalCodes() : undefined;
  let count = 0;
  let out = source.replace(IDENTIFY_CALL, (_all, expr, message, _code, offset) => {
    count++;
    if (group === "A") return expr;
    let symbol;
    if (dupMessages.has(message)) {
      const names = [...source.slice(0, offset).matchAll(/function (\w+)\(/g)];
      symbol = names.at(-1)?.[1];
    }
    const code = group === "B" ? codes[message] : uniqueConventionalCode(message, symbol);
    if (!code) throw new Error(`No conventional code for "${message}"`);
    return `coded(${expr}, "${code}")`;
  });
  if (out.includes("identify(")) throw new Error("Untransformed identify() call left in source");
  if (count > 0 || out.includes(IDENTIFY_IMPORT)) {
    const replacement = group === "A" ? "" : `import { coded } from "${errorsModule}";\n`;
    if (!out.includes(IDENTIFY_IMPORT)) throw new Error("identify() used without the runtime import");
    out = out.replace(IDENTIFY_IMPORT, replacement);
  }
  return out;
}
