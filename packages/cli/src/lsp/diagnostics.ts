import { compareBaseline } from "../baseline.js";
import { analyzeSource } from "../exposure.js";
import { findReuses, retiredHistory } from "../integrity.js";
import { languageOf } from "../languages/catalog.js";
import { findDuplicates } from "../registry.js";
import { scanSource, type ErrorSite, type FileScan } from "../scan.js";
import { splitSites } from "../sites.js";
import { DiagnosticSeverity, LineIndex, type Diagnostic } from "./protocol.js";
import type { ProjectState } from "./workspace.js";

export interface FileDiagnosticResult {
  diagnostics: Diagnostic[];
  fileScan: FileScan | null;
  /** Codes present in this file before or after the scan (to refresh other open docs on duplicate changes). */
  touchedCodes: Set<string>;
}

function siteRange(index: LineIndex, site: ErrorSite, preferCode: boolean) {
  if (preferCode && site.codeStart !== null && site.codeEnd !== null) {
    return index.rangeAt(site.codeStart, site.codeEnd);
  }
  return index.rangeAt(site.start, site.end);
}

/** Collect all valid sites across every file in the project, using `override` for `relPath`. */
export function collectProjectValidSites(project: ProjectState, relPath: string, override: FileScan): ErrorSite[] {
  const { namespace } = project.loaded.config;
  const allSites: ErrorSite[] = [];
  for (const [file, fs] of project.fileScans) {
    if (file === relPath) continue;
    allSites.push(...fs.sites);
  }
  allSites.push(...override.sites);
  return splitSites({ sites: allSites }, namespace).valid;
}

/**
 * Scan one file against the project's cached index, registry, and baseline, returning LSP
 * diagnostics mapped from Callsign's `CheckIssueType` definitions.
 */
export function diagnoseFile(project: ProjectState, relPath: string, text: string): FileDiagnosticResult {
  const lineIndex = new LineIndex(text);
  const { namespace, enforcement, exposure } = project.loaded.config;
  const prevScan = project.fileScans.get(relPath);
  const touchedCodes = new Set<string>();
  if (prevScan) {
    for (const s of prevScan.sites) {
      if (s.code) touchedCodes.add(s.code);
    }
  }

  let fileScan: FileScan;
  try {
    fileScan = scanSource(relPath, text, project.scan.index, project.scan.foreignIndex);
  } catch (err) {
    const message = `Parse error: ${(err as Error).message}`;
    project.fileProblems.set(relPath, message);
    const loc = (err as { loc?: { line: number; column: number } }).loc;
    const range = loc ? lineIndex.lineRange(loc.line, loc.column + 1, 1) : lineIndex.lineRange(1, 1, 1);
    return {
      diagnostics: [
        {
          range,
          severity: DiagnosticSeverity.Error,
          code: "parse-error",
          source: "callsign",
          message,
        },
      ],
      fileScan: null,
      touchedCodes,
    };
  }

  project.fileProblems.delete(relPath);
  project.fileScans.set(relPath, fileScan);
  for (const s of fileScan.sites) {
    if (s.code) touchedCodes.add(s.code);
  }

  const diagnostics: Diagnostic[] = [];
  const { valid, invalid, missing } = splitSites({ sites: fileScan.sites }, namespace);

  // 1. missing-identifier
  for (const s of missing) {
    diagnostics.push({
      range: siteRange(lineIndex, s, false),
      severity: DiagnosticSeverity.Error,
      code: "missing-identifier",
      source: "callsign",
      message:
        s.type === "failure-site"
          ? "Missing failure identifier: assign a code to the `callsign:failure` comment"
          : "Missing error identifier",
    });
  }

  // 2. invalid-identifier
  for (const s of invalid) {
    diagnostics.push({
      range: siteRange(lineIndex, s, true),
      severity: DiagnosticSeverity.Error,
      code: "invalid-identifier",
      source: "callsign",
      message: s.code
        ? `Invalid identifier ${s.code} (expected ${namespace}-XXXXXXXX)`
        : `Invalid identifier (expected a static ${namespace}-XXXXXXXX string literal)`,
    });
  }

  // 3. duplicate-identifier (project-wide)
  const allValid = collectProjectValidSites(project, relPath, fileScan);
  for (const dup of findDuplicates(allValid)) {
    for (const s of dup.sites) {
      if (s.file !== relPath) continue;
      diagnostics.push({
        range: siteRange(lineIndex, s, true),
        severity: DiagnosticSeverity.Error,
        code: "duplicate-identifier",
        source: "callsign",
        message: `Duplicate identifier: ${dup.code}`,
      });
    }
  }

  // 4. retired-code-reused
  const retired = retiredHistory(project.registry);
  for (const { site, retired: entry } of findReuses(valid, retired)) {
    diagnostics.push({
      range: siteRange(lineIndex, site, true),
      severity: DiagnosticSeverity.Error,
      code: "retired-code-reused",
      source: "callsign",
      message: `${site.code} was retired from ${entry.file}${entry.symbol ? ` (${entry.symbol})` : ""} and cannot identify a different error`,
    });
  }

  // 5. unresolved-error (strict or baseline enforcement)
  if (enforcement === "strict") {
    for (const a of fileScan.ambiguous) {
      diagnostics.push({
        range: lineIndex.lineRange(a.line, a.column, a.expression.length),
        severity: DiagnosticSeverity.Warning,
        code: "unresolved-error",
        source: "callsign",
        message: `Cannot tell whether \`${a.expression}\` creates an error: ${a.reason}`,
      });
    }
  } else if (enforcement === "baseline" && project.baseline) {
    const { uncovered } = compareBaseline(fileScan.ambiguous, project.baseline);
    for (const a of uncovered) {
      diagnostics.push({
        range: lineIndex.lineRange(a.line, a.column, a.expression.length),
        severity: DiagnosticSeverity.Warning,
        code: "unresolved-error",
        source: "callsign",
        message: `Cannot tell whether \`${a.expression}\` creates an error: ${a.reason}`,
      });
    }
  }

  // 6. stale-code-reference (exposure: strict, JS/TS only)
  if (exposure === "strict" && !languageOf(relPath)) {
    try {
      const { findings } = analyzeSource(relPath, text, project.registry, namespace);
      for (const f of findings) {
        if (f.severity !== "violation") continue;
        const stale = f.references
          .filter((r) => r.kind === "retired")
          .map((r) => r.code)
          .join(", ");
        const staleRef = f.references.find((r) => r.kind === "retired");
        diagnostics.push({
          range: lineIndex.lineRange(staleRef?.line ?? f.line),
          severity: DiagnosticSeverity.Error,
          code: "stale-code-reference",
          source: "callsign",
          message: `This failure's function shows its older, retired code ${stale} and not its current code ${f.code}`,
        });
      }
    } catch {
      // Exposure analysis is best-effort if the file could not be analyzed.
    }
  }

  return { diagnostics, fileScan, touchedCodes };
}
