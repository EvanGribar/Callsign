import type { CheckIssue } from "./check.js";
import { formatCliCommand, formatCliJsonCommand } from "./runner.js";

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

/** Safe auto-fixable actions in deterministic execution order. */
const AUTO_FIX_ORDER = ["restore-registry-history", "generate", "prune-baseline"] as const;
export type AutoFixAction = (typeof AUTO_FIX_ORDER)[number];

/** Safe auto-fixable actions allowed inside `doctor --fix` in deterministic order. */
export const DOCTOR_AUTO_FIX_ORDER = ["generate", "prune-baseline"] as const;
export type DoctorAutoFixAction = (typeof DOCTOR_AUTO_FIX_ORDER)[number];

/** Validate a user-supplied git revision before interpolating it into a command or hint. */
function safeBaseRevision(base: string | undefined): string | null {
  return base !== undefined && /^[\w./@^~-]+$/.test(base) && !base.startsWith("-") ? base : null;
}

/** Ordered list of unique safe auto-fixable actions present in a set of issues. */
export function orderedAutoFixActions(issues: readonly { fix: { action: string; autoFixable: boolean } }[]): AutoFixAction[] {
  const present = new Set(issues.filter((i) => i.fix.autoFixable).map((i) => i.fix.action));
  return AUTO_FIX_ORDER.filter((a) => present.has(a));
}

/** Format a human-facing terminal command for one safe auto-fix action using the detected runner. */
export function formatAutoFixCommand(action: AutoFixAction, runner: string, base?: string): string {
  switch (action) {
    case "restore-registry-history": {
      const rev = safeBaseRevision(base) ?? "<base>";
      return formatCliCommand(runner, `recover --from ${rev}`);
    }
    case "generate":
      return formatCliCommand(runner, "generate");
    case "prune-baseline":
      return formatCliCommand(runner, "baseline --prune");
  }
}

export function fixHint(
  issue: Omit<CheckIssue, "fix">,
  {
    registryFile,
    baselineFile,
    configFile = "callsign.config.json",
    base,
    runner = "callsign",
  }: { registryFile: string; baselineFile: string; configFile?: string; base?: string; runner?: string },
): FixHint {
  const generateJson = formatCliJsonCommand(runner, "generate");
  const generateCmd = formatCliCommand(runner, "generate");
  switch (issue.type) {
    case "retired-code-reused":
      return {
        action: "replace-reused-identifier",
        command: formatCliJsonCommand(runner, "generate --fix-reused"),
        autoFixable: false,
        instructions:
          `A retired code is never given to another error. Run \`${formatCliCommand(runner, "generate --fix-reused")}\`: it gives this error a new code and leaves the retired record as it is. If it cannot be rewritten automatically, remove the identify() wrapper or the code in the \`callsign:failure\` comment by hand and run \`${generateCmd}\`. Do not edit the registry.`,
      };
    case "registry-code-removed":
    case "registry-history-modified": {
      // The base is user input: only offer it as a command when it is a plain revision name.
      const rev = safeBaseRevision(base);
      const target = rev ?? "<base>";
      return {
        action: "restore-registry-history",
        command: rev ? formatCliJsonCommand(runner, `recover --from ${rev}`) : null,
        autoFixable: rev !== null,
        instructions: `Registry history was lost or rewritten. Run \`${formatCliCommand(runner, `recover --from ${target}`)}\`: it restores every code and retired record from the base branch, keeps your newer entries, and never touches source. Then commit ${registryFile}. Do not regenerate or hand-edit the registry to make check pass.`,
      };
    }
    case "identifier-changed":
      return {
        action: "revert-identifier-change",
        command: null,
        autoFixable: false,
        instructions:
          `An error keeps its code for life. Put the original code back in the source (it is named in the message), then run \`${generateCmd}\`. If this replacement is deliberate (for example the error was rewritten from scratch), run \`${formatCliCommand(runner, "check --allow-identifier-changes")}\` and say why in the pull request.`,
      };
    case "integrity-base-unavailable":
      return {
        action: "fetch-base-history",
        command: null,
        autoFixable: false,
        instructions: "Make the base revision available (in CI: actions/checkout with fetch-depth: 0, or git fetch origin <base>), or leave out --base. Do not skip this check to make CI pass.",
      };
    case "stale-code-reference":
      return {
        action: "update-shown-code",
        command: null,
        autoFixable: false,
        instructions: `The message this failure shows names a retired code. Replace that string, in the same function, with the code written in the callsign:failure comment (named in the message), then run \`${formatCliCommand(runner, "check")}\` again. If the retired code is shown on purpose, move it out of this function or set "exposure": "report" in ${configFile}.`,
      };
    case "baseline-stale":
      return {
        action: "prune-baseline",
        command: formatCliJsonCommand(runner, "baseline --prune"),
        autoFixable: true,
        instructions: `This location was fixed or moved. Run \`${formatCliCommand(runner, "baseline --prune")}\` to drop it from ${baselineFile} (it never adds entries), then commit the baseline.`,
      };
    case "baseline-missing":
      return {
        action: "record-baseline",
        command: formatCliJsonCommand(runner, "baseline"),
        autoFixable: false,
        instructions: `Record the existing ambiguous locations once with \`${formatCliCommand(runner, "baseline")}\` and commit ${baselineFile}. Only do this when adopting baseline enforcement, with the project owner's agreement.`,
      };
    case "baseline-invalid":
      return {
        action: "restore-baseline",
        command: null,
        autoFixable: false,
        instructions: `Restore ${baselineFile} from git (git checkout -- ${baselineFile}), then check again. Never regenerate it to make check pass.`,
      };
    case "missing-identifier":
      return {
        action: "generate",
        command: generateJson,
        autoFixable: true,
        instructions: `Run \`${generateCmd}\` to give this error a code and register it, then commit the source and registry together.`,
      };
    case "registry-missing":
    case "registry-out-of-date":
      return {
        action: "generate",
        command: generateJson,
        autoFixable: true,
        instructions: `Run \`${generateCmd}\` to bring ${registryFile} in step with the source, then commit it with the source.`,
      };
    case "registry-conflict":
      return {
        action: "generate",
        command: generateJson,
        autoFixable: true,
        instructions: `Run \`${generateCmd}\`: it combines both sides of the merge conflict in ${registryFile} (keeping every code) and rebuilds it from the merged source. Then git add it and finish the merge. Never resolve it by hand.`,
      };
    case "duplicate-identifier":
      return {
        action: "remove-duplicate-identifier",
        command: formatCliJsonCommand(runner, "generate --fix-duplicates"),
        autoFixable: false,
        instructions:
          `Run \`${formatCliCommand(runner, "generate --fix-duplicates")}\`: it keeps the code on the original (the location the registry names) and gives copies new codes. If the duplicate is reported with fixable: false, remove the identify() wrapper or the code in the \`callsign:failure\` comment from the copy by hand (check git log), then run \`${generateCmd}\`.`,
      };
    case "invalid-identifier":
      return {
        action: "replace-invalid-identifier",
        command: generateJson,
        autoFixable: false,
        instructions:
          `Remove this identify() wrapper or the code in the \`callsign:failure\` comment by hand (never invent a code). If the error is ambiguous, add \`// callsign-track\` on the line above it. Then run \`${generateCmd}\` to assign a valid code.`,
      };
    case "unresolved-error":
      return {
        action: "resolve-unresolved-error",
        command: null,
        autoFixable: false,
        instructions: `Make the error provable (import the class or factory directly, or list the package's error in packageErrors in ${configFile}), add \`// callsign-track\` on the line above and run \`${generateCmd}\` to assign a code, or add \`// callsign-ignore\` on the line above if it should not get a code. Then check again. Never invent a code by hand or add the location to the baseline to make check pass.`,
      };
    case "parse-error":
      return {
        action: "fix-syntax-or-exclude",
        command: null,
        autoFixable: false,
        instructions: `Fix the syntax error, or add the file to exclude in ${configFile} if it is not project source, then check again.`,
      };
    case "registry-invalid":
      return /namespace .* does not match/.test(issue.message)
        ? {
            action: "fix-registry-namespace",
            command: null,
            autoFixable: false,
            instructions: `Make the namespace in ${registryFile} and ${configFile} agree (restore the one that changed from git), then run \`${generateCmd}\`.`,
          }
        : {
            action: "restore-registry",
            command: null,
            autoFixable: false,
            instructions: `Restore ${registryFile} from git (git checkout -- ${registryFile}), then run \`${generateCmd}\`. Never delete it.`,
          };
  }
}
