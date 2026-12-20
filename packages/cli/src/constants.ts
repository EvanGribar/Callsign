import { readFileSync } from "node:fs";

declare const __CALLSIGN_VERSION__: string | undefined;

/** The CLI version, from its package.json (release-please bumps it there), or inlined at bundle time. */
export const VERSION: string =
  typeof __CALLSIGN_VERSION__ === "string"
    ? __CALLSIGN_VERSION__
    : (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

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
