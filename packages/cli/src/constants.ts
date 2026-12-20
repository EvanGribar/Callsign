import { readFileSync } from "node:fs";

/** The CLI version, from its package.json (release-please bumps it there). */
export const VERSION: string = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

/** Exit codes are part of the public contract. */
export const EXIT = { ok: 0, failed: 1, error: 2 } as const;

/** Default path for the reviewed failure annotation plan file. */
export const DEFAULT_PLAN = ".callsign/annotation-plan.json";

/** The value that names the registry in the working tree for `callsign diff`. */
export const CURRENT = "current";

export const REPO_URL = "https://github.com/EvanGribar/Callsign";

/** A documentation page as it was at `version`, readable without a checkout of the repository. */
export function docsUrl(version: string, page: string): string {
  return `${REPO_URL}/blob/v${version}/docs/${page}`;
}
