import { isValidCode } from "./ids.js";
import type { ErrorSite, ScanResult } from "./scan-types.js";

/** Public, JSON-friendly view of a site (no byte offsets). */
export interface SiteView {
  file: string;
  line: number;
  column: number;
  symbol: string | null;
  kind: string | null;
  message: string | null;
  /** Fixed text of a template literal message, with `${…}` for each substitution; null when not applicable. */
  messagePattern: string | null;
  code: string | null;
  /** `failure-site` for an explicit failure mark; absent for errors. */
  type?: "failure-site";
}

export function viewSite(site: ErrorSite): SiteView {
  return {
    file: site.file,
    line: site.line,
    column: site.column,
    symbol: site.symbol,
    kind: site.kind,
    message: site.message,
    messagePattern: site.messagePattern,
    code: site.code,
    ...(site.type ? { type: site.type } : {}),
  };
}

/** Sites with a code (`identified`, split into `valid` and `invalid` for the namespace) and without one (`missing`). */
export function splitSites(scan: Pick<ScanResult, "sites">, namespace: string) {
  const identified = scan.sites.filter((s) => s.code !== null);
  const valid = identified.filter((s) => isValidCode(s.code!, namespace));
  const invalid = identified.filter((s) => !isValidCode(s.code!, namespace));
  const missing = scan.sites.filter((s) => s.code === null);
  return { identified, valid, invalid, missing };
}
