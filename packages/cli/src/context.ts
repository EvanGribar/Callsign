/**
 * `callsign context`: everything an agent needs to start debugging one code, in one answer.
 *
 * It joins what `inspect` knows (registry, live source location) with a source excerpt, recent
 * git history of the file, where the code was in the release the report came from, and, when
 * given a Sentry event, a short summary of that event. It works offline: the event is a JSON
 * file the agent already has, and nothing here calls Sentry or any other service.
 */
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { isSymlink, resolveInside } from "./boundary.js";
import { git } from "./changed.js";
import type { LoadedConfig } from "./config.js";
import { CODE_PATTERN } from "./ids.js";
import { ManifestFileError } from "./manifests.js";
import { inspect, inspectRelease, type InspectResult, type ReleaseInspectResult } from "./project.js";
import { loadRegistry, registryPath } from "./registry.js";

/** The tag, attribute or field name Callsign uses in monitoring tools. */
const CODE_NAME = "callsign.code";
const MAX_EVENT_BYTES = 8 * 1024 * 1024;

export interface ExcerptLine {
  line: number;
  text: string;
}

export interface EventSummary {
  eventId: string | null;
  release: string | null;
  environment: string | null;
  level: string | null;
  /** Error class and message of the last (outermost raised) exception, when the event has one. */
  exception: { type: string | null; value: string | null } | null;
  /** The innermost stack frames, top of the stack first. */
  frames: { file: string | null; function: string | null; line: number | null; inApp: boolean | null }[];
}

export interface ContextResult {
  code: string;
  /** `failure-site` for an explicit `// callsign:failure` mark, otherwise `error`. */
  type: "error" | "failure-site";
  inspect: InspectResult;
  /** Lines around the current location, or null when the file or line is not available. */
  excerpt: { file: string; lines: ExcerptLine[] } | null;
  /** The last few commits that touched the file, newest first. Empty outside a git checkout. */
  history: { commit: string; date: string; subject: string }[];
  release: {
    /** The release that was asked for, or the one reported by the event. */
    reported: string | null;
    status: "not-reported" | "no-manifest" | "not-in-manifest" | "matched";
    manifest: ReleaseInspectResult["manifest"] | null;
    released: ReleaseInspectResult["released"] | null;
    /** The code as it was in that release, when the manifest records a commit that is in this checkout. */
    releasedExcerpt: { file: string; lines: ExcerptLine[] } | null;
  };
  event: EventSummary | null;
  /** Plain-language observations the agent should not miss. */
  notes: string[];
}

export class EventFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EventFileError";
  }
}

// ---------------------------------------------------------------- Sentry events

type Json = { [key: string]: unknown };

function obj(v: unknown): Json | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** Sentry writes tags as an object, as `[key, value]` pairs, or as `{ key, value }` objects. */
export function eventTag(event: Json, name: string): string | null {
  const tags = event.tags;
  if (Array.isArray(tags)) {
    for (const t of tags) {
      if (Array.isArray(t) && t[0] === name) return str(t[1]);
      const o = obj(t);
      if (o && o.key === name) return str(o.value);
    }
    return null;
  }
  return str(obj(tags)?.[name]);
}

/** Read an event file (`-` is stdin), refusing a missing, unreadable or oversized one before reading it all. */
export function readEventFile(path: string | number): string {
  const label = path === 0 ? "stdin" : String(path);
  try {
    if (typeof path === "string") {
      const st = statSync(path);
      if (!st.isFile()) throw new EventFileError(`The event file ${label} is not a regular file`);
      if (st.size > MAX_EVENT_BYTES) throw new EventFileError("The event is larger than 8 MB");
    }
    return readFileSync(path, "utf8");
  } catch (err) {
    if (err instanceof EventFileError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    throw new EventFileError(
      code === "ENOENT"
        ? `The event file ${label} does not exist`
        : `The event file ${label} could not be read: ${(err as Error).message}`,
    );
  }
}

/** Parse the text of a Sentry event (as saved from the UI, the API or an MCP tool). */
export function parseEvent(text: string): Json {
  if (Buffer.byteLength(text) > MAX_EVENT_BYTES) throw new EventFileError("The event is larger than 8 MB");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    throw new EventFileError(`The event is not valid JSON: ${(err as Error).message}`);
  }
  const event = obj(raw);
  if (!event) throw new EventFileError("The event must be a JSON object");
  return event;
}

/** The Callsign code a Sentry event carries, or null. */
export function eventCode(event: Json): string | null {
  const code = eventTag(event, CODE_NAME) ?? str(obj(obj(event.contexts)?.callsign)?.code) ?? str(event[CODE_NAME]);
  return code !== null && CODE_PATTERN.test(code) ? code : null;
}

function eventRelease(event: Json): string | null {
  const r = event.release;
  return str(r) ?? str(obj(r)?.version) ?? eventTag(event, "release");
}

export function summarizeEvent(event: Json): EventSummary {
  const values = obj(event.exception)?.values;
  const list = Array.isArray(values) ? values : [];
  const last = obj(list[list.length - 1]);
  const frames = obj(last?.stacktrace)?.frames;
  const top = (Array.isArray(frames) ? frames : [])
    .map(obj)
    .filter((f): f is Json => f !== null)
    .reverse()
    .slice(0, 5)
    .map((f) => ({
      file: str(f.filename) ?? str(f.abs_path),
      function: str(f.function),
      line: typeof f.lineno === "number" ? f.lineno : null,
      inApp: typeof f.in_app === "boolean" ? f.in_app : null,
    }));
  return {
    eventId: str(event.event_id) ?? str(event.eventID) ?? str(event.id),
    release: eventRelease(event),
    environment: str(event.environment),
    level: str(event.level),
    exception: last ? { type: str(last.type), value: str(last.value) } : null,
    frames: top,
  };
}

// ---------------------------------------------------------------- source and history

function excerptOf(text: string, line: number, radius: number): ExcerptLine[] {
  const all = text.split(/\r?\n/);
  const from = Math.max(1, line - radius);
  const to = Math.min(all.length, line + radius);
  const out: ExcerptLine[] = [];
  for (let n = from; n <= to; n++) out.push({ line: n, text: all[n - 1]! });
  return out;
}

function readExcerpt(loaded: LoadedConfig, file: string, line: number | null, radius: number): ExcerptLine[] | null {
  if (line === null) return null;
  try {
    const target = resolveInside(loaded.root, file, "registry entry file");
    if (isSymlink(target)) return null;
    return excerptOf(readFileSync(target, "utf8"), line, radius);
  } catch {
    return null;
  }
}

function recentHistory(loaded: LoadedConfig, file: string, count: number): ContextResult["history"] {
  try {
    const rel = relative(loaded.root, resolveInside(loaded.root, file, "registry entry file"))
      .split(sep)
      .join("/");
    const out = git(loaded.root, ["log", `-n${count}`, "--format=%h%x09%aI%x09%s", "--", rel]);
    return out
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => {
        const [commit = "", date = "", ...subject] = l.split("\t");
        return { commit, date, subject: subject.join("\t") };
      });
  } catch {
    return [];
  }
}

function releasedExcerpt(
  loaded: LoadedConfig,
  commit: string | null,
  file: string,
  line: number,
  radius: number,
): ContextResult["release"]["releasedExcerpt"] {
  if (commit === null || !/^[0-9a-f]{7,64}$/i.test(commit) || isAbsolute(file) || file.split("/").includes(".."))
    return null;
  try {
    // Without `./`, git resolves the project-relative manifest path from the repository root.
    const text = git(loaded.root, ["show", `${commit}:./${file}`]);
    return { file, lines: excerptOf(text, line, radius) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- the result

export interface ContextOptions {
  /** A release version or a manifest path, as for `inspect --manifest`. */
  release?: string;
  /** A parsed Sentry event, for its release and summary. */
  event?: Json;
  /** Lines of source on each side of the location. Default 8. */
  radius?: number;
}

/** Null when the code is not in the registry. Throws ManifestFileError for a manifest that exists but is invalid. */
export async function context(
  loaded: LoadedConfig,
  code: string,
  options: ContextOptions = {},
): Promise<ContextResult | null> {
  const found = await inspect(loaded, code);
  if (!found) return null;
  const radius = options.radius ?? 8;
  const entry = loadRegistry(registryPath(loaded.root, loaded.config.registry))?.errors[code];
  const type = entry?.type === "failure-site" ? "failure-site" : "error";
  const event = options.event ? summarizeEvent(options.event) : null;
  const reported = options.release ?? event?.release ?? null;
  const notes: string[] = [];

  const release: ContextResult["release"] = {
    reported,
    status: "not-reported",
    manifest: null,
    released: null,
    releasedExcerpt: null,
  };
  if (reported !== null) {
    try {
      const { result, manifest } = await inspectRelease(loaded, code, reported, {
        versionOnly: options.release === undefined,
      });
      release.manifest = manifest;
      if (!result) {
        release.status = "not-in-manifest";
        notes.push(
          `${code} is not in the manifest for release ${manifest.release}: it was added after that release, or the report came from a different build.`,
        );
      } else {
        release.status = "matched";
        release.released = result.released;
        release.releasedExcerpt = releasedExcerpt(
          loaded,
          manifest.commit,
          result.released.file,
          result.released.line,
          radius,
        );
        if (result.released.file !== found.source.file || result.released.symbol !== found.source.symbol) {
          notes.push(
            `Since release ${manifest.release} this code moved from ${result.released.file}${result.released.symbol ? ` (${result.released.symbol})` : ""} to ${found.source.file}${found.source.symbol ? ` (${found.source.symbol})` : ""}. The reported failure ran the older code.`,
          );
        }
      }
    } catch (err) {
      // A manifest that is missing only means "unknown"; one that is unreadable is reported as an error.
      if (!(err instanceof ManifestFileError) || err.type !== "manifest-not-found") throw err;
      release.status = "no-manifest";
      notes.push(
        `No release manifest was found for "${reported}", so the location may differ from the one that failed. Use \`git log\` on the file, or write manifests at release time (\`callsign manifest\`).`,
      );
    }
  }

  if (found.status === "retired")
    notes.push(
      `${code} is retired: the code was removed or replaced. Check the history before assuming it still runs.`,
    );
  else if (!found.sourceVerified)
    notes.push("The registry lists this code as active, but it was not found in source. Run `callsign check`.");
  if (type === "failure-site")
    notes.push(
      "This is an explicit failure mark, not a thrown error: the report points at the place that handles or reports the failure, not at where it started.",
    );
  if (options.event && eventCode(options.event) !== null && eventCode(options.event) !== code) {
    notes.push(`The event carries ${eventCode(options.event)}, not ${code}.`);
  }

  return {
    code,
    type,
    inspect: found,
    excerpt:
      found.status === "active"
        ? ((l) => (l ? { file: found.source.file, lines: l } : null))(
            readExcerpt(loaded, found.source.file, found.source.line, radius),
          )
        : null,
    history: recentHistory(loaded, found.source.file, 5),
    release,
    event,
    notes,
  };
}
