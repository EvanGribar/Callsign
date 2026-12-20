import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { CheckIssue, CheckIssueType, CheckResult } from "./check.js";
import { CONFIG_FILE } from "./config.js";
import { fixHint, type FixHint } from "./hints.js";
import { normalizeRelPosix } from "./util.js";
import type { WorkspaceCheckResult, WorkspaceIssue } from "./workspace-run.js";

export const SARIF_SCHEMA = "https://json.schemastore.org/sarif-2.1.0.json";
export const SARIF_VERSION = "2.1.0";
const TOOL_NAME = "Callsign";
const TOOL_INFORMATION_URI = "https://github.com/EvanGribar/Callsign";

declare const __CALLSIGN_VERSION__: string | undefined;

const DEFAULT_VERSION: string =
  typeof __CALLSIGN_VERSION__ === "string"
    ? __CALLSIGN_VERSION__
    : (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export type SarifRuleId = CheckIssueType | "namespace-conflict";
export type SarifLevel = "error" | "warning" | "note" | "none";

export interface SarifMessage {
  text: string;
}

export interface SarifMultiformatMessage {
  text: string;
  markdown?: string;
}

export interface SarifReportingDescriptor {
  id: SarifRuleId;
  shortDescription: SarifMessage;
  fullDescription: SarifMessage;
  help: SarifMultiformatMessage;
  defaultConfiguration: {
    level: SarifLevel;
  };
}

export interface SarifArtifactLocation {
  uri: string;
}

export interface SarifRegion {
  startLine: number;
}

export interface SarifPhysicalLocation {
  artifactLocation: SarifArtifactLocation;
  region?: SarifRegion;
}

export interface SarifLocation {
  physicalLocation?: SarifPhysicalLocation;
}

export interface SarifResult {
  ruleId: SarifRuleId;
  ruleIndex: number;
  level: SarifLevel;
  message: SarifMessage;
  locations?: SarifLocation[];
  partialFingerprints: Record<string, string>;
  properties?: Record<string, unknown>;
}

export interface SarifInvocation {
  executionSuccessful: boolean;
  exitCode?: number;
}

export interface SarifRun {
  tool: {
    driver: {
      name: string;
      version: string;
      informationUri: string;
      rules: SarifReportingDescriptor[];
    };
  };
  invocations: SarifInvocation[];
  results: SarifResult[];
}

export interface SarifLog {
  $schema: typeof SARIF_SCHEMA;
  version: typeof SARIF_VERSION;
  runs: SarifRun[];
}

interface RuleCopy {
  shortDescription: string;
  fullDescription: string;
}

const DEFAULT_HINT_CONTEXT = {
  registryFile: ".callsign/errors.json",
  baselineFile: ".callsign/baseline.json",
} as const;

const NAMESPACE_CONFLICT_HELP = `Give each project its own namespace in its ${CONFIG_FILE}. Only change a namespace before its codes ship; otherwise ask the owner, because existing codes keep the old one.`;

/** Exhaustive metadata for every Callsign check rule (all 18 CheckIssueType values + namespace-conflict). */
const RULE_COPY: Record<SarifRuleId, RuleCopy> = {
  "parse-error": {
    shortDescription: "Source file could not be parsed",
    fullDescription:
      "Callsign encountered a syntax or read error while analyzing a source file, so the scan could not complete for that file.",
  },
  "missing-identifier": {
    shortDescription: "Error location is missing a Callsign identifier",
    fullDescription: "A supported error or failure location does not have a persistent Callsign error code assigned.",
  },
  "duplicate-identifier": {
    shortDescription: "Callsign identifier is used at more than one location",
    fullDescription:
      "The same Callsign error code appears on multiple distinct error locations, making incidents ambiguous.",
  },
  "invalid-identifier": {
    shortDescription: "Callsign identifier format or namespace is invalid",
    fullDescription:
      "An error location carries a Callsign identifier that does not match the project's configured namespace or expected code format.",
  },
  "registry-missing": {
    shortDescription: "Callsign registry file is missing",
    fullDescription:
      "Source files contain valid Callsign identifiers, but the configured error registry file does not exist.",
  },
  "registry-invalid": {
    shortDescription: "Callsign registry file is invalid",
    fullDescription:
      "The Callsign error registry file could not be parsed, failed schema validation, or has a namespace that disagrees with callsign.config.json.",
  },
  "registry-conflict": {
    shortDescription: "Callsign registry file contains git merge conflict markers",
    fullDescription:
      "The Callsign error registry file has unresolved git merge conflict markers and must be reconciled with callsign generate.",
  },
  "registry-out-of-date": {
    shortDescription: "Callsign registry is out of date with source files",
    fullDescription:
      "The Callsign error registry does not match the active, retired, or updated error locations found in source.",
  },
  "unresolved-error": {
    shortDescription: "Ambiguous location may raise an error Callsign cannot prove",
    fullDescription:
      "Under strict or baseline enforcement, Callsign found a throw or error expression it cannot prove creates a new error.",
  },
  "baseline-missing": {
    shortDescription: "Callsign baseline file is missing",
    fullDescription: "Baseline enforcement is enabled, but the configured baseline file does not exist.",
  },
  "baseline-invalid": {
    shortDescription: "Callsign baseline file is invalid",
    fullDescription: "The configured Callsign baseline file could not be read or failed validation.",
  },
  "baseline-stale": {
    shortDescription: "Baseline entry no longer matches an ambiguous location",
    fullDescription:
      "A recorded ambiguous location in the Callsign baseline file has been fixed or moved and can be pruned.",
  },
  "retired-code-reused": {
    shortDescription: "Retired Callsign code was reused on a different error",
    fullDescription:
      "A previously retired Callsign error code is being used on a different error location; retired codes must never be reassigned.",
  },
  "registry-code-removed": {
    shortDescription: "Registered Callsign code was removed from registry history",
    fullDescription:
      "Compared with the base git revision, a previously registered Callsign code was deleted from the registry instead of being retired.",
  },
  "registry-history-modified": {
    shortDescription: "Retired registry record or namespace history was modified",
    fullDescription:
      "Compared with the base git revision, an immutable retired registry record or the registry namespace was rewritten.",
  },
  "identifier-changed": {
    shortDescription: "Existing error location's Callsign identifier was replaced",
    fullDescription:
      "Compared with the base git revision, an error location's persistent Callsign code was replaced with a different code.",
  },
  "integrity-base-unavailable": {
    shortDescription: "Base git revision registry could not be read for integrity check",
    fullDescription:
      "Registry history comparison (--base) was requested, but the base revision or its registry could not be read from git.",
  },
  "stale-code-reference": {
    shortDescription: "Failure function references a retired code instead of its current code",
    fullDescription:
      "Under strict exposure checking, a function with a callsign:failure annotation references an older retired code instead of its active code.",
  },
  "namespace-conflict": {
    shortDescription: "Multiple workspace projects share the same Callsign namespace",
    fullDescription:
      "Two or more projects in a workspace declare the same Callsign namespace, so their error codes cannot be distinguished.",
  },
};

function ruleHelpText(id: SarifRuleId): string {
  if (id === "namespace-conflict") return NAMESPACE_CONFLICT_HELP;
  return fixHint({ type: id, message: "" }, DEFAULT_HINT_CONTEXT).instructions;
}

export const SARIF_RULE_IDS: readonly SarifRuleId[] = Object.keys(RULE_COPY) as SarifRuleId[];

export const SARIF_RULES: readonly SarifReportingDescriptor[] = SARIF_RULE_IDS.map((id) => ({
  id,
  shortDescription: { text: RULE_COPY[id].shortDescription },
  fullDescription: { text: RULE_COPY[id].fullDescription },
  help: { text: ruleHelpText(id) },
  defaultConfiguration: { level: "error" },
}));

const RULE_INDEX = new Map<SarifRuleId, number>(SARIF_RULE_IDS.map((id, i) => [id, i]));

type AnyCheckIssue = (CheckIssue | WorkspaceIssue) & {
  workspace?: string;
  fix: FixHint | { action: "choose-namespace"; command: null; autoFixable: false; instructions: string };
};

function toSarifUri(file: string): string {
  return normalizeRelPosix(file)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function fingerprintFor(issue: AnyCheckIssue, uri: string | undefined, occurrence: number): string {
  const key = JSON.stringify([
    issue.type,
    issue.workspace ?? "",
    uri ?? "",
    issue.code ?? "",
    issue.symbol ?? "",
    issue.expression ?? "",
    issue.message,
  ]);
  return createHash("sha256").update(`${key}#${occurrence}`).digest("hex");
}

function toSarifResult(issue: AnyCheckIssue, seen: Map<string, number>): SarifResult {
  const uri = issue.file ? toSarifUri(issue.file) : undefined;
  const baseKey = JSON.stringify([
    issue.type,
    issue.workspace ?? "",
    uri ?? "",
    issue.code ?? "",
    issue.symbol ?? "",
    issue.expression ?? "",
    issue.message,
  ]);
  const occurrence = seen.get(baseKey) ?? 0;
  seen.set(baseKey, occurrence + 1);

  const result: SarifResult = {
    ruleId: issue.type,
    ruleIndex: RULE_INDEX.get(issue.type)!,
    level: "error",
    message: { text: issue.message },
    partialFingerprints: {
      "callsign/v1": fingerprintFor(issue, uri, occurrence),
    },
  };

  if (uri !== undefined) {
    const physicalLocation: SarifPhysicalLocation = {
      artifactLocation: { uri },
    };
    if (issue.line !== undefined && Number.isInteger(issue.line) && issue.line >= 1) {
      physicalLocation.region = { startLine: issue.line };
    }
    result.locations = [{ physicalLocation }];
  }

  const properties: Record<string, unknown> = {
    fix: issue.fix,
  };
  if (issue.code !== undefined) properties.code = issue.code;
  if (issue.workspace !== undefined) properties.workspace = issue.workspace;
  result.properties = properties;

  return result;
}

/** Format a single-project or workspace `callsign check` result as a SARIF 2.1.0 log. */
export function formatSarif(result: CheckResult | WorkspaceCheckResult, options: { version?: string } = {}): SarifLog {
  const seen = new Map<string, number>();
  const results = (result.issues as readonly AnyCheckIssue[]).map((issue) => toSarifResult(issue, seen));

  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: TOOL_NAME,
            version: options.version ?? DEFAULT_VERSION,
            informationUri: TOOL_INFORMATION_URI,
            rules: [...SARIF_RULES],
          },
        },
        invocations: [
          {
            executionSuccessful: true,
            exitCode: result.ok ? 0 : 1,
          },
        ],
        results,
      },
    ],
  };
}
