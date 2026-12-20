import { resolveInside } from "../boundary.js";
import { inspect, type InspectResult } from "../project.js";
import type { ErrorSite } from "../scan-types.js";
import { LineIndex, pathToUri, type Hover, type Location, type Position, type Range } from "./protocol.js";
import type { LspWorkspace, ProjectState } from "./workspace.js";

const CODE_IN_LINE = /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,9}-[0-9A-F]{8})(?![A-Za-z0-9-])/g;

interface CodeHit {
  code: string;
  range: Range;
}

/**
 * Find a Callsign code at `position` inside a string literal, template literal, or
 * `callsign:failure` comment.
 */
function findCodeAtPosition(text: string, position: Position, sites: ErrorSite[]): CodeHit | null {
  const lineIndex = new LineIndex(text);
  const offset = lineIndex.offsetAt(position);

  // 1. Exact match against scanned ErrorSite code spans (identify() string literals and callsign:failure marks).
  for (const s of sites) {
    if (!s.code || s.codeStart === null || s.codeEnd === null) continue;
    if (offset >= s.codeStart && offset <= s.codeEnd) {
      return { code: s.code, range: lineIndex.rangeAt(s.codeStart, s.codeEnd) };
    }
  }

  // 2. Fallback: code literal on the cursor line inside quotes/backticks or a `callsign:failure` comment.
  const lines = text.split(/\r?\n/);
  const lineText = lines[position.line];
  if (!lineText) return null;

  const isFailureCommentLine = /callsign:failure\b/.test(lineText);
  for (const m of lineText.matchAll(CODE_IN_LINE)) {
    const code = m[1]!;
    const startChar = m.index!;
    const endChar = startChar + code.length;
    if (position.character < startChar || position.character > endChar) continue;

    if (isFailureCommentLine) {
      return {
        code,
        range: {
          start: { line: position.line, character: startChar },
          end: { line: position.line, character: endChar },
        },
      };
    }

    // Check if enclosed in quotes or backticks on this line.
    const before = lineText.slice(0, startChar);
    const after = lineText.slice(endChar);
    const inQuotes =
      (before.includes('"') && after.includes('"')) ||
      (before.includes("'") && after.includes("'")) ||
      (before.includes("`") && after.includes("`"));
    if (inQuotes) {
      return {
        code,
        range: {
          start: { line: position.line, character: startChar },
          end: { line: position.line, character: endChar },
        },
      };
    }
  }
  return null;
}

interface ResolvedCode {
  owner: ProjectState;
  info: InspectResult;
  liveSite?: ErrorSite;
}

async function resolveCode(
  workspace: LspWorkspace,
  code: string,
  preferred?: ProjectState,
): Promise<ResolvedCode | null> {
  const owner = workspace.findProjectForCode(code, preferred);
  if (!owner) return null;

  const entry = owner.registry?.errors[code];
  if (entry) {
    let liveSite: ErrorSite | undefined;
    if (entry.status === "active") {
      // Check cached FileScans (which reflect live open buffers first).
      const preferredScan = owner.fileScans.get(entry.file);
      liveSite = preferredScan?.sites.find((s) => s.code === code);
      if (!liveSite) {
        for (const fs of owner.fileScans.values()) {
          liveSite = fs.sites.find((s) => s.code === code);
          if (liveSite) break;
        }
      }
    }
    if (liveSite && (entry.status !== "active" || liveSite.kind !== null)) {
      return {
        owner,
        liveSite,
        info: {
          code,
          status: entry.status,
          kind: liveSite.kind ?? entry.kind,
          message: liveSite.message ?? entry.message,
          messagePattern: liveSite.messagePattern ?? null,
          source: {
            file: liveSite.file,
            line: liveSite.line,
            column: liveSite.column,
            symbol: liveSite.symbol ?? entry.symbol,
          },
          sourceVerified: true,
        },
      };
    }
    if (entry.status === "retired") {
      return {
        owner,
        info: {
          code,
          status: "retired",
          kind: entry.kind,
          message: entry.message,
          messagePattern: null,
          source: {
            file: entry.file,
            line: null,
            column: null,
            symbol: entry.symbol,
          },
          sourceVerified: false,
        },
      };
    }
  }

  // Fallback to project.ts `inspect` (handles cases not yet in cache or where full resolution is needed).
  try {
    const inspected = await inspect(owner.loaded, code);
    if (!inspected) return null;
    const liveSite = owner.fileScans.get(inspected.source.file)?.sites.find((s) => s.code === code);
    return { owner, info: inspected, liveSite };
  } catch {
    return null;
  }
}

export async function computeHover(
  workspace: LspWorkspace,
  project: ProjectState,
  relPath: string,
  text: string,
  position: Position,
): Promise<Hover | null> {
  const sites = project.fileScans.get(relPath)?.sites ?? [];
  const hit = findCodeAtPosition(text, position, sites);
  if (!hit) return null;

  const resolved = await resolveCode(workspace, hit.code, project);
  if (!resolved) return null;

  const { info } = resolved;
  const lines: string[] = [`**\`${info.code}\`** · \`${info.status}\``, ""];
  if (info.kind) lines.push(`- **Kind:** \`${info.kind}\``);
  if (info.source.symbol) lines.push(`- **Symbol:** \`${info.source.symbol}\``);
  const loc = info.source.line !== null ? `${info.source.file}:${info.source.line}` : info.source.file;
  lines.push(`- **Location:** \`${loc}\``);
  if (info.message !== null) {
    lines.push(`- **Message:** ${info.message}`);
  } else if (info.messagePattern !== null) {
    lines.push(`- **Message pattern:** \`${info.messagePattern}\``);
  }
  if (info.status === "active" && !info.sourceVerified) {
    lines.push("", "_Warning: registered as active but not found in current source._");
  }

  return {
    contents: { kind: "markdown", value: lines.join("\n") },
    range: hit.range,
  };
}

export async function computeDefinition(
  workspace: LspWorkspace,
  project: ProjectState,
  relPath: string,
  text: string,
  position: Position,
): Promise<Location | null> {
  const sites = project.fileScans.get(relPath)?.sites ?? [];
  const hit = findCodeAtPosition(text, position, sites);
  if (!hit) return null;

  const resolved = await resolveCode(workspace, hit.code, project);
  if (!resolved) return null;

  const { owner, info, liveSite } = resolved;
  if (info.status !== "active" || !info.sourceVerified || info.source.line === null) return null;

  let absPath: string;
  try {
    absPath = resolveInside(owner.loaded.root, info.source.file, "definition target");
  } catch {
    return null;
  }

  const targetSource = workspace.readSource(owner, info.source.file);
  let range: Range;
  if (targetSource !== null) {
    const idx = new LineIndex(targetSource);
    range = liveSite
      ? idx.rangeAt(liveSite.start, liveSite.end)
      : idx.lineRange(info.source.line, info.source.column ?? 1);
  } else {
    const line0 = Math.max(0, info.source.line - 1);
    const col0 = Math.max(0, (info.source.column ?? 1) - 1);
    range = { start: { line: line0, character: col0 }, end: { line: line0, character: col0 } };
  }

  return { uri: pathToUri(absPath), range };
}
