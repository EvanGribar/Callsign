import type { Io } from "./cli.js";

export { EXIT, VERSION } from "./constants.js";
export async function run(argv: string[], io?: Io): Promise<number> {
  const { run: runCli } = await import("./cli.js");
  return runCli(argv, io);
}
export {
  loadConfig,
  ConfigError,
  CONFIG_FILE,
  EXTENDS_ROOT,
  RUNTIME_MODULE,
  ENFORCEMENT_LEVELS,
  type CallsignConfig,
  type Enforcement,
  type LoadedConfig,
} from "./config.js";
export { CODE_PATTERN, isValidCode, mintCode } from "./ids.js";
export {
  scanProject,
  scanSource,
  SUPPORTED_CONSTRUCTORS,
  type AmbiguousSite,
  type ErrorSite,
  type ScanOptions,
  type ScanResult,
} from "./scan.js";
export { ErrorIndex } from "./errors.js";
export {
  loadRegistry,
  readRegistry,
  serializeRegistry,
  reconcile,
  findDuplicates,
  RegistryError,
  type Registry,
} from "./registry.js";
export { init, scanSummary, inspect, inspectRelease } from "./project.js";
export { list, type ListFilter } from "./list.js";
export { generate, type GenerateOptions, type GenerateResult, type GenerateScope } from "./generate.js";
export {
  check,
  checkAndFix,
  type AppliedFix,
  type CheckFixOptions,
  type CheckFixPreview,
  type CheckResult,
  type CheckIssue,
  type CheckIssueType,
  type CheckScope,
} from "./check.js";
export {
  updateBaseline,
  readBaseline,
  compareBaseline,
  BaselineError,
  type Baseline,
  type BaselineEntry,
  type BaselineResult,
} from "./baseline.js";
export { resolveDuplicate, type DuplicateResolution } from "./duplicates.js";
export { manifest, locateManifest, readManifest, ManifestFileError, type ManifestFile } from "./manifests.js";
export {
  diff,
  formatMarkdown,
  formatWorkspaceMarkdown,
  formatText,
  DiffSourceError,
  CURRENT,
  type DiffResult,
  type DiffSource,
  type DiffEntry,
  type ChangedCode,
  type WorkspaceMarkdownEntry,
} from "./diff.js";
export { recover, type RecoverResult, type RecoverOptions } from "./recover.js";
export {
  eject,
  ejectWorkspace,
  type EjectArtifact,
  type EjectFileEdit,
  type EjectOptions,
  type EjectResult,
  type ManualFollowUp,
  type WorkspaceEjectResult,
} from "./eject.js";
export {
  formatSarif,
  SARIF_RULES,
  SARIF_RULE_IDS,
  SARIF_SCHEMA,
  SARIF_VERSION,
  type SarifLog,
  type SarifRun,
  type SarifResult,
  type SarifReportingDescriptor,
  type SarifRuleId,
  type SarifLevel,
  type SarifInvocation,
  type SarifLocation,
  type SarifPhysicalLocation,
} from "./sarif.js";
export {
  formatGithub,
  escapeGithubProperty,
  escapeGithubMessage,
  type FormatGithubOptions,
} from "./github.js";
