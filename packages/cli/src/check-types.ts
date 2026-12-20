export type CheckIssueType =
  | "parse-error"
  | "missing-identifier"
  | "duplicate-identifier"
  | "invalid-identifier"
  | "registry-missing"
  | "registry-invalid"
  | "registry-conflict"
  | "registry-out-of-date"
  /** Strict or baseline enforcement: a location that may raise an error, but that Callsign cannot prove creates one. */
  | "unresolved-error"
  /** Baseline enforcement: the baseline file does not exist. */
  | "baseline-missing"
  /** Baseline enforcement: the baseline file cannot be read. */
  | "baseline-invalid"
  /** Baseline enforcement: a recorded location is gone (fixed or moved), so the baseline can shrink. */
  | "baseline-stale"
  /** A retired code is on an error that is not the one it was retired from. */
  | "retired-code-reused"
  /** Compared with `--base`: a code that was in the registry there is gone. */
  | "registry-code-removed"
  /** Compared with `--base`: a retired record, or the namespace, was changed. */
  | "registry-history-modified"
  /** Compared with `--base`: an error's code was replaced by a new one. */
  | "identifier-changed"
  /** `--base` was given but the registry at the base could not be read. */
  | "integrity-base-unavailable"
  /** Exposure strict: a failure annotation's function shows a retired code and not its own. */
  | "stale-code-reference";

/**
 * A machine-readable fix for one `check` issue, so an agent can act on it
 * without parsing the message.
 *
 * - `action` names the fix and is stable across releases.
 * - `command` is the Callsign command that applies it, or null when a person
 *   (or agent) has to edit a file first.
 * - `autoFixable` is true when running `command` alone fixes the issue.
 * - `instructions` says the same thing in one sentence.
 */
export interface FixHint {
  action:
    | "generate"
    | "remove-duplicate-identifier"
    | "replace-invalid-identifier"
    | "fix-syntax-or-exclude"
    | "restore-registry"
    | "fix-registry-namespace"
    | "resolve-unresolved-error"
    | "record-baseline"
    | "restore-baseline"
    | "prune-baseline"
    | "replace-reused-identifier"
    | "restore-registry-history"
    | "revert-identifier-change"
    | "fetch-base-history"
    | "update-shown-code";
  command: string | null;
  autoFixable: boolean;
  instructions: string;
}

export interface CheckIssue {
  type: CheckIssueType;
  message: string;
  file?: string;
  line?: number;
  code?: string;
  /** For unresolved-error and baseline-stale: the location's function and expression, as the baseline stores them. */
  symbol?: string | null;
  expression?: string;
  /** How to fix this issue, for agents. */
  fix: FixHint;
}
