import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { CODE_PATTERN } from "./ids.js";

/** Reading release manifests written by `callsign manifest` (see project.ts). */

const manifestSchema = z.object({
  schemaVersion: z.literal(1),
  namespace: z.string(),
  release: z.string(),
  commit: z.string().nullable(),
  errors: z.record(
    z.string().regex(CODE_PATTERN, "invalid identifier format"),
    z.object({
      file: z.string(),
      line: z.number().int().positive(),
      symbol: z.string().nullable(),
      kind: z.string().nullable(),
      message: z.string().nullable(),
    }),
  ),
});

export type ManifestFile = z.output<typeof manifestSchema>;

export class ManifestFileError extends Error {
  constructor(
    readonly type: "manifest-not-found" | "manifest-invalid",
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "ManifestFileError";
  }
}

/** Where `callsign manifest --out` files are usually kept, relative to the project root. */
export function manifestCandidates(release: string): string[] {
  const versions = [...new Set([release, release.replace(/^v/, ""), release.startsWith("v") ? release : `v${release}`])];
  return versions.flatMap((v) => [`callsign-manifest-${v}.json`, `.callsign/manifests/${v}.json`, `.callsign/manifests/callsign-manifest-${v}.json`]);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Find a manifest from a file path or a release version. A value that names an
 * existing file (relative to the project root, or absolute) is read directly.
 * Otherwise it is treated as a release and looked up in the usual places.
 */
export function locateManifest(root: string, value: string): string {
  const direct = isAbsolute(value) ? value : resolvePath(root, value);
  if (isFile(direct)) return direct;
  const tried = manifestCandidates(value);
  for (const rel of tried) {
    const path = join(root, rel);
    if (existsSync(path) && isFile(path)) return path;
  }
  throw new ManifestFileError("manifest-not-found", `No manifest found for "${value}"`, [
    `Not a file, and none of these exist: ${tried.join(", ")}`,
    "Write one at release time with `callsign manifest --release <version> --out callsign-manifest-<version>.json`, or pass the manifest's path.",
  ]);
}

export function readManifest(path: string): ManifestFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ManifestFileError("manifest-invalid", `Manifest ${path} is not valid JSON`, [(err as Error).message]);
  }
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ManifestFileError(
      "manifest-invalid",
      `Manifest ${path} failed validation`,
      parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`),
    );
  }
  return parsed.data;
}
