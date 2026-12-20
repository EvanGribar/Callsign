/** Release manifests: writing them (`callsign manifest`) and reading them back (`inspect --manifest`). */
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { z } from "zod";
import { BoundaryError, isInsideRoot, isSymlink } from "./boundary.js";
import { git } from "./changed.js";
import { checkProject, type CheckIssue } from "./check.js";
import type { LoadedConfig } from "./config.js";
import { CODE_PATTERN, NAMESPACE_PATTERN } from "./ids.js";
import { emptyRegistry } from "./registry.js";
import { detectCliRunner, formatCliCommand } from "./runner.js";
import { formatIssues, versionProblem } from "./util.js";

const manifestSchema = z.strictObject({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  namespace: z.string().regex(NAMESPACE_PATTERN, "invalid namespace format"),
  release: z.string().min(1),
  commit: z.string().nullable(),
  errors: z.record(
    z.string().regex(CODE_PATTERN, "invalid identifier format"),
    z.strictObject({
      /** Absent for errors; `failure-site` for an explicit failure mark (manifest schemaVersion 2). */
      type: z.literal("failure-site").optional(),
      file: z.string(),
      line: z.number().int().positive(),
      symbol: z.string().nullable(),
      kind: z.string().nullable(),
      message: z.string().nullable(),
    }),
  ),
});

export type ManifestFile = z.output<typeof manifestSchema>;

export class ManifestError extends Error {
  constructor(
    readonly issues: CheckIssue[],
    runner = "callsign",
  ) {
    super(
      `Cannot build a release manifest: the project has ${issues.length} consistency issue(s). Run \`${formatCliCommand(runner, "check")}\`.`,
    );
    this.name = "ManifestError";
  }
}

/**
 * Snapshot active identifiers with their source locations for a release.
 * Refuses to run unless `check` passes, so a manifest never records
 * unregistered, duplicated or stale identifiers.
 */
export async function manifest(loaded: LoadedConfig, release: string): Promise<ManifestFile> {
  const { result, scan, registry: read } = await checkProject(loaded);
  if (!result.ok) throw new ManifestError(result.issues, detectCliRunner(loaded.root).runner);

  const registry = read ?? emptyRegistry(loaded.config.namespace);
  const errors: ManifestFile["errors"] = {};
  for (const s of [...scan.sites].sort((a, b) => a.code!.localeCompare(b.code!))) {
    const entry = registry.errors[s.code!]!;
    errors[s.code!] = {
      ...(entry.type ? { type: entry.type } : {}),
      file: s.file,
      line: s.line,
      symbol: entry.symbol,
      kind: entry.kind,
      message: entry.message,
    };
  }
  let commit: string | null;
  try {
    commit = git(loaded.root, ["rev-parse", "HEAD"]).trim();
  } catch {
    commit = null;
  }
  const hasFailures = Object.values(errors).some((e) => e.type !== undefined);
  return { schemaVersion: hasFailures ? 2 : 1, namespace: loaded.config.namespace, release, commit, errors };
}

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

/** A release name an event may supply: no separators, no leading dash. */
const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._+@-]{0,127}$/;

/** Where `callsign manifest --out` files are usually kept, relative to the project root. */
function manifestCandidates(release: string): string[] {
  const versions = [
    ...new Set([release, release.replace(/^v/, ""), release.startsWith("v") ? release : `v${release}`]),
  ];
  return versions.flatMap((v) => [
    `callsign-manifest-${v}.json`,
    `.callsign/manifests/${v}.json`,
    `.callsign/manifests/callsign-manifest-${v}.json`,
  ]);
}

function isProjectFile(root: string, path: string): boolean {
  if (!isInsideRoot(root, path) || isSymlink(path)) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Find a manifest from a file path or a release version. A value that names an
 * existing file inside the project root is read directly.
 * Otherwise it is treated as a release and looked up in the usual places.
 */
export function locateManifest(root: string, value: string, options: { versionOnly?: boolean } = {}): string {
  if (options.versionOnly) {
    // The value came from outside (for example a Sentry event): it names a release, never a path.
    if (!VERSION_NAME.test(value)) {
      throw new ManifestFileError("manifest-not-found", `"${value.slice(0, 80)}" is not a usable release name`, [
        "Only letters, digits and . _ + @ - are accepted when the release comes from an event.",
      ]);
    }
  } else {
    const direct = isAbsolute(value) ? value : resolvePath(root, value);
    if (!isInsideRoot(root, direct)) {
      throw new BoundaryError(`Manifest path resolves outside the project root: ${value}`);
    }
    if (isProjectFile(root, direct)) return direct;
  }
  const tried = manifestCandidates(value);
  for (const rel of tried) {
    const path = join(root, rel);
    if (isProjectFile(root, path)) return path;
  }
  throw new ManifestFileError("manifest-not-found", `No manifest found for "${value}"`, [
    `Not a file, and none of these exist: ${tried.join(", ")}`,
    "Write one at release time with `callsign manifest --release <version> --out callsign-manifest-<version>.json`, or pass the manifest's path.",
  ]);
}

export function readManifest(path: string, root?: string): ManifestFile {
  if (root !== undefined && !isInsideRoot(root, path)) {
    throw new BoundaryError(`Manifest path resolves outside the project root: ${path}`);
  }
  if (isSymlink(path)) {
    throw new BoundaryError(`Manifest path cannot be a symbolic link: ${path}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new ManifestFileError("manifest-invalid", `Manifest ${path} is not valid JSON`, [(err as Error).message]);
  }
  const stale = versionProblem(raw, "schemaVersion", [1, 2]);
  if (stale)
    throw new ManifestFileError("manifest-invalid", `Manifest ${path} has an unsupported format version`, [stale]);
  const parsed = manifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ManifestFileError(
      "manifest-invalid",
      `Manifest ${path} failed validation`,
      formatIssues(parsed.error.issues),
    );
  }
  if (parsed.data.schemaVersion < 2) {
    const typed = Object.entries(parsed.data.errors).find(([, e]) => e.type !== undefined);
    if (typed) {
      throw new ManifestFileError("manifest-invalid", `Manifest ${path} failed validation`, [
        `errors.${typed[0]}.type: failure sites need schemaVersion 2`,
      ]);
    }
  }
  return parsed.data;
}
