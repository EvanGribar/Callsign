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

export type EventSource = "sentry" | "problem-details" | "opentelemetry" | "posthog" | "pino" | "unknown";

export interface EventSummary {
  source: EventSource;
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

const PINO_LEVELS: Record<number, string> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

function validCode(v: string | null): string | null {
  return v !== null && CODE_PATTERN.test(v) ? v : null;
}

function isProblemDetails(event: Json): boolean {
  return typeof event.status === "number" || str(event.title) !== null || str(event.type) !== null;
}

/** Read an OpenTelemetry attribute from either a plain object map or an OTLP `{ key, value }` array. */
function otelAttr(attrs: unknown, key: string): string | null {
  if (Array.isArray(attrs)) {
    for (const item of attrs) {
      const o = obj(item);
      if (!o || o.key !== key) continue;
      const val = obj(o.value);
      const s = val ? str(val.stringValue) : str(o.value);
      if (s !== null) return s;
    }
    return null;
  }
  return str(obj(attrs)?.[key]);
}

function otelEventCode(event: Json): string | null {
  const direct = validCode(otelAttr(event.attributes, CODE_NAME));
  if (direct !== null) return direct;
  if (Array.isArray(event.events)) {
    for (const ev of event.events) {
      const fromEvent = validCode(otelAttr(obj(ev)?.attributes, CODE_NAME));
      if (fromEvent !== null) return fromEvent;
    }
  }
  return null;
}

function detectEventSource(event: Json): EventSource {
  if (
    event.event_id !== undefined ||
    event.eventID !== undefined ||
    event.tags !== undefined ||
    event.contexts !== undefined ||
    obj(event.exception)?.values !== undefined ||
    event.breadcrumbs !== undefined
  ) {
    return "sentry";
  }
  if (
    event.spanId !== undefined ||
    event.traceId !== undefined ||
    event.span_id !== undefined ||
    event.trace_id !== undefined ||
    event.attributes !== undefined ||
    Array.isArray(event.events)
  ) {
    return "opentelemetry";
  }
  const props = obj(event.properties);
  if (
    props !== null &&
    (event.event !== undefined ||
      event.distinct_id !== undefined ||
      event.uuid !== undefined ||
      str(props[CODE_NAME]) !== null ||
      props.$exception_list !== undefined ||
      props.$exception_type !== undefined ||
      props.$exception_message !== undefined ||
      props.$release !== undefined)
  ) {
    return "posthog";
  }
  if (isProblemDetails(event)) {
    return "problem-details";
  }
  if (
    typeof event.level === "number" ||
    str(event[CODE_NAME]) !== null ||
    obj(event.err) !== null ||
    str(event.msg) !== null
  ) {
    return "pino";
  }
  return "unknown";
}

/** The Callsign code a telemetry event carries, or null. */
export function eventCode(event: Json): string | null {
  return (
    validCode(eventTag(event, CODE_NAME)) ??
    validCode(str(obj(obj(event.contexts)?.callsign)?.code)) ??
    otelEventCode(event) ??
    validCode(str(obj(event.properties)?.[CODE_NAME])) ??
    validCode(str(event[CODE_NAME])) ??
    (isProblemDetails(event) ? validCode(str(event.code)) : null)
  );
}

function eventRelease(event: Json): string | null {
  const r = event.release;
  return str(r) ?? str(obj(r)?.version) ?? eventTag(event, "release");
}

function pinoLevel(v: unknown): string | null {
  if (typeof v === "number") return PINO_LEVELS[v] ?? String(v);
  return str(v);
}

export function summarizeEvent(event: Json): EventSummary {
  const source = detectEventSource(event);
  if (source === "problem-details") {
    const type = str(event.title);
    const value = str(event.detail);
    return {
      source,
      eventId: str(event.incidentId),
      release: null,
      environment: null,
      level: null,
      exception: type !== null || value !== null ? { type, value } : null,
      frames: [],
    };
  }
  if (source === "opentelemetry") {
    const resourceAttrs = obj(event.resource)?.attributes ?? event.resourceAttributes;
    let exception: { type: string | null; value: string | null } | null = null;
    if (Array.isArray(event.events)) {
      const spanEvents = event.events.map(obj).filter((e): e is Json => e !== null);
      const preferred = spanEvents.filter((e) => e.name === "exception");
      const candidates = preferred.length > 0 ? preferred : spanEvents;
      for (let i = candidates.length - 1; i >= 0; i--) {
        const attrs = candidates[i]!.attributes;
        const type = otelAttr(attrs, "exception.type");
        const value = otelAttr(attrs, "exception.message");
        if (type !== null || value !== null) {
          exception = { type, value };
          break;
        }
      }
    }
    return {
      source,
      eventId: str(event.spanId) ?? str(event.span_id) ?? str(event.traceId) ?? str(event.trace_id),
      release: otelAttr(resourceAttrs, "service.version") ?? otelAttr(event.attributes, "service.version"),
      environment:
        otelAttr(resourceAttrs, "deployment.environment") ??
        otelAttr(resourceAttrs, "deployment.environment.name") ??
        otelAttr(event.attributes, "deployment.environment"),
      level: null,
      exception,
      frames: [],
    };
  }
  if (source === "posthog") {
    const props = obj(event.properties) ?? {};
    const list = Array.isArray(props.$exception_list) ? props.$exception_list : [];
    const last = obj(list[list.length - 1]);
    const type = str(last?.type) ?? str(props.$exception_type);
    const value = str(last?.value) ?? str(last?.message) ?? str(props.$exception_message);
    return {
      source,
      eventId: str(event.uuid) ?? str(event.distinct_id),
      release: str(props.$release),
      environment: str(props.$environment) ?? str(props.environment),
      level: str(props.$level) ?? str(props.level),
      exception: type !== null || value !== null ? { type, value } : null,
      frames: [],
    };
  }
  if (source === "pino") {
    const err = obj(event.err);
    const type = str(err?.type) ?? str(err?.name);
    const value = str(err?.message) ?? str(event.msg);
    return {
      source,
      eventId: null,
      release: eventRelease(event),
      environment: str(event.environment) ?? str(event.env),
      level: pinoLevel(event.level),
      exception: type !== null || value !== null ? { type, value } : null,
      frames: [],
    };
  }
  if (source === "unknown") {
    return {
      source,
      eventId: str(event.id),
      release: eventRelease(event),
      environment: str(event.environment),
      level: str(event.level),
      exception: null,
      frames: [],
    };
  }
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
    source,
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
