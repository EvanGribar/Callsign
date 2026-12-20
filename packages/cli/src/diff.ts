/**
 * `callsign diff`: how the set of error identifiers changed between two
 * points in a project's life (release manifests, git revisions, or the
 * current registry). Line numbers are ignored, like the registry itself.
 */
import { git } from "./changed.js";
import type { LoadedConfig } from "./config.js";
import { ManifestFileError, locateManifest, readManifest } from "./manifests.js";
import { loadRegistry, parseRegistryText, registryPath, type Registry } from "./registry.js";
import { normalizeRelPosix } from "./util.js";
import { relative, sep, isAbsolute } from "node:path";

import { CURRENT } from "./constants.js";

/** The value that names the registry in the working tree. */
export { CURRENT };

export interface DiffEntry {
  file: string;
  symbol: string | null;
  kind: string | null;
  message: string | null;
}

/** One side of a diff, described so a reader can tell what was compared. */
export interface DiffSource {
  ref: string;
  type: "manifest" | "git" | "current";
  /** Manifest path, or the registry path read from git / the working tree. */
  path: string;
  /** Release (manifests) or resolved commit (git). */
  release: string | null;
  commit: string | null;
  namespace: string | null;
}

export type DiffField = "file" | "symbol" | "kind" | "message";

export interface ChangedCode {
  code: string;
  /** Which fields changed. `file`/`symbol` make it relocated, `kind`/`message` make it modified. */
  changed: DiffField[];
  from: DiffEntry;
  to: DiffEntry;
}

export interface DiffResult {
  from: DiffSource;
  to: DiffSource;
  summary: { added: number; retired: number; relocated: number; modified: number; unchanged: number };
  added: Array<{ code: string } & DiffEntry>;
  retired: Array<{ code: string } & DiffEntry>;
  /** Moved to another file or function; kind and message unchanged. */
  relocated: ChangedCode[];
  /** Kind or message changed (it may also have moved). */
  modified: ChangedCode[];
  notes: string[];
}

export class DiffSourceError extends Error {
  constructor(
    readonly type: "diff-source-not-found" | "manifest-invalid" | "registry-invalid",
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "DiffSourceError";
  }
}

interface Side {
  source: DiffSource;
  /** Active identifiers only. */
  errors: Map<string, DiffEntry>;
}

function entry(e: DiffEntry): DiffEntry {
  return { file: e.file, symbol: e.symbol, kind: e.kind, message: e.message };
}

function fromRegistry(source: DiffSource, registry: Registry | null): Side {
  const errors = new Map<string, DiffEntry>();
  for (const [code, e] of Object.entries(registry?.errors ?? {})) if (e.status === "active") errors.set(code, entry(e));
  return { source: { ...source, namespace: registry?.namespace ?? null }, errors };
}

function shown(root: string, path: string): string {
  const rel = relative(root, path).split(sep).join("/");
  return rel.startsWith("..") || isAbsolute(rel) ? path : rel;
}

function resolveCommit(root: string, ref: string): string | null {
  if (ref.length === 0 || ref.startsWith("-")) return null;
  try {
    return git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  } catch {
    return null;
  }
}

function isManifestPath(ref: string): boolean {
  return /\.json$/i.test(ref);
}

/**
 * Read one side. `current` is the working-tree registry; a manifest file or a
 * release with a manifest comes next; anything else is tried as a git revision,
 * whose committed registry is read. `mergeBase` compares against the point
 * where HEAD branched off, like `check --changed`.
 */
function readSide(loaded: LoadedConfig, ref: string, mergeBase: boolean, manifestRoot: string = loaded.root): Side {
  const root = loaded.root;
  const regRel = normalizeRelPosix(loaded.config.registry);
  if (ref === CURRENT) {
    const source: DiffSource = { ref, type: "current", path: regRel, release: null, commit: null, namespace: null };
    return fromRegistry(source, loadRegistry(registryPath(root, loaded.config.registry)));
  }

  const jsonPath = isManifestPath(ref);
  const boundaryRoot = jsonPath && isAbsolute(ref) ? manifestRoot : root;
  let manifestPath: string | null = null;
  try {
    manifestPath = locateManifest(boundaryRoot, ref, { versionOnly: !jsonPath });
  } catch (err) {
    if (!(err instanceof ManifestFileError)) throw err;
  }
  if (manifestPath) {
    const m = readManifest(manifestPath, boundaryRoot);
    const errors = new Map<string, DiffEntry>();
    for (const [code, e] of Object.entries(m.errors)) errors.set(code, entry(e));
    return {
      source: {
        ref,
        type: "manifest",
        path: shown(root, manifestPath),
        release: m.release,
        commit: m.commit,
        namespace: m.namespace,
      },
      errors,
    };
  }

  let commit = resolveCommit(root, ref);
  if (!commit) {
    throw new DiffSourceError(
      "diff-source-not-found",
      `"${ref}" is not a manifest, a release with a manifest, or a git revision`,
      [
        `Write manifests at release time with \`callsign manifest --release <version> --out callsign-manifest-<version>.json\`, or pass a branch, tag or commit.`,
        `Use "${CURRENT}" for the registry in the working tree.`,
      ],
    );
  }
  if (mergeBase) {
    try {
      commit = git(root, ["merge-base", commit, "HEAD"]).trim();
    } catch {
      // No common ancestor: compare with the revision itself.
    }
  }
  const source: DiffSource = { ref, type: "git", path: regRel, release: null, commit, namespace: null };
  let text: string | null;
  try {
    // `./` makes the path relative to the project root, not the repository root.
    text = git(root, ["show", `${commit}:./${regRel}`]);
  } catch {
    text = null; // The registry did not exist at that revision.
  }
  try {
    return fromRegistry(source, text === null ? null : parseRegistryText(text).registry);
  } catch (err) {
    throw new DiffSourceError(
      "registry-invalid",
      `The registry at ${ref} (${regRel}) could not be read: ${(err as Error).message}`,
      (err as { details?: string[] }).details ?? [],
    );
  }
}

const RELOCATION: DiffField[] = ["file", "symbol"];
const MODIFICATION: DiffField[] = ["kind", "message"];

/** Compare two sides. `to` defaults to the registry in the working tree. */
export function diff(
  loaded: LoadedConfig,
  fromRef: string,
  toRef: string = CURRENT,
  options: { manifestRoot?: string } = {},
): DiffResult {
  const manifestRoot = options.manifestRoot ?? loaded.root;
  const to = readSide(loaded, toRef, false, manifestRoot);
  const from = readSide(loaded, fromRef, toRef === CURRENT && fromRef !== CURRENT, manifestRoot);
  const result: DiffResult = {
    from: from.source,
    to: to.source,
    summary: { added: 0, retired: 0, relocated: 0, modified: 0, unchanged: 0 },
    added: [],
    retired: [],
    relocated: [],
    modified: [],
    notes: [],
  };
  for (const code of [...new Set([...from.errors.keys(), ...to.errors.keys()])].sort()) {
    const a = from.errors.get(code);
    const b = to.errors.get(code);
    if (!a) result.added.push({ code, ...b! });
    else if (!b) result.retired.push({ code, ...a });
    else {
      const changed = [...RELOCATION, ...MODIFICATION].filter((f) => a[f] !== b[f]);
      if (changed.length === 0) result.summary.unchanged++;
      else if (changed.some((f) => MODIFICATION.includes(f))) result.modified.push({ code, changed, from: a, to: b });
      else result.relocated.push({ code, changed, from: a, to: b });
    }
  }
  result.summary.added = result.added.length;
  result.summary.retired = result.retired.length;
  result.summary.relocated = result.relocated.length;
  result.summary.modified = result.modified.length;

  if (from.source.namespace && to.source.namespace && from.source.namespace !== to.source.namespace) {
    result.notes.push(`The namespace changed from ${from.source.namespace} to ${to.source.namespace}.`);
  }
  for (const side of [from, to]) {
    if (side.source.type === "git" && side.source.namespace === null) {
      result.notes.push(
        `${side.source.ref} has no registry at ${side.source.path}, so it counts as having no identifiers.`,
      );
    }
  }
  return result;
}

function hasChanges(r: DiffResult): boolean {
  return r.added.length + r.retired.length + r.relocated.length + r.modified.length > 0;
}

/** A short label for one side, e.g. `release 1.2.0`, `main (3f2a9c1b2d4e)`, `working tree`. */
function describeSource(s: DiffSource): string {
  if (s.type === "current") return "working tree";
  if (s.type === "manifest") return `release ${s.release}`;
  return s.commit && !s.commit.startsWith(s.ref) ? `${s.ref} (${s.commit.slice(0, 12)})` : s.ref.slice(0, 12);
}

function where(e: DiffEntry): string {
  return `${e.file}${e.symbol ? ` (${e.symbol})` : ""}`;
}

function quote(m: string | null): string {
  return m === null ? "(none)" : JSON.stringify(m);
}

function fieldChange(c: ChangedCode, f: DiffField): string {
  const fmt = f === "message" ? quote : (v: string | null) => v ?? "(none)";
  return `${f} ${fmt(c.from[f])} → ${fmt(c.to[f])}`;
}

/** Plain text for a terminal. */
export function formatText(r: DiffResult): string {
  const lines = [`Callsign diff: ${describeSource(r.from)} → ${describeSource(r.to)}`];
  const s = r.summary;
  lines.push(
    `${s.added} added, ${s.retired} retired, ${s.relocated} relocated, ${s.modified} modified, ${s.unchanged} unchanged`,
  );
  for (const n of r.notes) lines.push(`Note: ${n}`);
  for (const a of r.added) lines.push(`  + ${a.code}  ${where(a)}${a.message !== null ? `  ${quote(a.message)}` : ""}`);
  for (const a of r.retired)
    lines.push(`  - ${a.code}  ${where(a)}${a.message !== null ? `  ${quote(a.message)}` : ""}`);
  for (const c of r.relocated) lines.push(`  → ${c.code}  ${where(c.from)} → ${where(c.to)}`);
  for (const c of r.modified)
    lines.push(`  ~ ${c.code}  ${where(c.to)}: ${c.changed.map((f) => fieldChange(c, f)).join("; ")}`);
  return lines.join("\n");
}

/**
 * Text for a Markdown table cell. Error messages and file names come from source code, which in a
 * pull request is untrusted, and this output is posted by a bot. Everything that could render as
 * HTML, a link, an image, a mention or an issue reference is neutralized, and control characters
 * are dropped.
 */
function cell(v: string | null): string {
  if (v === null || v === "") return "";
  return (
    v
      .replace(/\r?\n/g, " ")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip ASCII/Unicode control and bidi characters from untrusted Markdown cells
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/[\\|`*_~[\]()!#:]/g, (c) => `\\${c}`)
      .replace(/@/g, "@\u200b")
      .trim()
  );
}

/** Untrusted text in a code span: nothing inside renders (no HTML, links or mentions). */
function code(v: string | null): string {
  if (v === null || v === "") return "";
  const inner = v
    .replace(/\r?\n/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Strip ASCII/Unicode control and bidi characters from untrusted Markdown code spans
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "'");
  return `\`${inner}\``;
}

/** GitHub-flavored Markdown, for a pull request comment or a job summary. */
export function formatMarkdown(r: DiffResult): string {
  const s = r.summary;
  const out = [`### Callsign: error identifier changes`, ""];
  out.push(`Comparing **${cell(describeSource(r.from))}** → **${cell(describeSource(r.to))}**.`, "");
  if (!hasChanges(r)) {
    out.push(`No error identifiers were added, retired, relocated or modified (${s.unchanged} unchanged).`);
  } else {
    out.push(`| Added | Retired | Relocated | Modified | Unchanged |`, `| --: | --: | --: | --: | --: |`);
    out.push(`| ${s.added} | ${s.retired} | ${s.relocated} | ${s.modified} | ${s.unchanged} |`);
  }
  for (const n of r.notes) out.push("", `> ${cell(n)}`);
  const section = (title: string, explain: string, header: string, rows: string[]) => {
    if (rows.length === 0) return;
    out.push("", `#### ${title} (${rows.length})`, "", explain, "", header, header.replace(/[^|]+/g, " --- "), ...rows);
  };
  section(
    "Added",
    "New identifiers. Anything that matches on error codes (alerts, docs, support macros) can start using them.",
    "| Code | File | Function | Type | Message |",
    r.added.map(
      (a) => `| \`${a.code}\` | ${code(a.file)} | ${code(a.symbol)} | ${code(a.kind)} | ${code(a.message)} |`,
    ),
  );
  section(
    "Retired",
    "These errors no longer exist in the source. Their codes are never reused; check alerts or docs that mention them.",
    "| Code | File | Function | Type | Message |",
    r.retired.map(
      (a) => `| \`${a.code}\` | ${code(a.file)} | ${code(a.symbol)} | ${code(a.kind)} | ${code(a.message)} |`,
    ),
  );
  section(
    "Relocated",
    "Same error, new place. The code is unchanged.",
    "| Code | From | To |",
    r.relocated.map((c) => `| \`${c.code}\` | ${code(where(c.from))} | ${code(where(c.to))} |`),
  );
  section(
    "Modified",
    "Same code, but the error's type or message changed.",
    "| Code | Location | Change |",
    r.modified.map(
      (c) => `| \`${c.code}\` | ${code(where(c.to))} | ${code(c.changed.map((f) => fieldChange(c, f)).join("; "))} |`,
    ),
  );
  return out.join("\n") + "\n";
}

export type WorkspaceMarkdownEntry = { dir: string; namespace: string } & (
  | DiffResult
  | { skipped: { message: string } }
);

/** GitHub-flavored Markdown for a workspace diff (one section per project). */
export function formatWorkspaceMarkdown(entries: readonly WorkspaceMarkdownEntry[]): string {
  return entries
    .map((entry) => {
      const label = entry.dir === "." ? "Workspace root" : cell(entry.dir);
      const ns = cell(entry.namespace);
      const body = "skipped" in entry ? `Skipped: ${cell(entry.skipped.message)}\n` : formatMarkdown(entry);
      return `### ${label} (${ns})\n\n${body}`;
    })
    .join("\n");
}
