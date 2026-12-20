import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { Command, CommanderError } from "commander";
import { CURRENT, DEFAULT_PLAN, docsUrl, EXIT, VERSION } from "./constants.js";
import { formatAutoFixCommand, type AutoFixAction } from "./hints.js";
import { detectCliRunner, formatCliCommand, formatCliJsonCommand } from "./runner.js";
import { describeSite as describe, normalizeRelPosix, stripControls } from "./util.js";
import { hasWorkspaceDeclaration, withWorkspaceCache } from "./workspace-cache.js";
import type { BaselineEntry, BaselineResult } from "./baseline.js";
import type { CheckFixPreview, CheckResult } from "./check.js";
import type { ContextResult, EventSource } from "./context.js";
import type { DoctorCheck, DoctorResult } from "./doctor.js";
import type { EjectResult, WorkspaceEjectResult } from "./eject.js";
import type { ExposureReport } from "./exposure.js";
import type { FailureReport } from "./failures.js";
import type { GenerateResult } from "./generate.js";
import type { LanguageUse } from "./languages/detect.js";
import type { ListEntry } from "./list.js";
import type { InitAdvice, InspectResult, ReleaseInspectResult, ScanSummary } from "./project.js";
import type { RecoverResult } from "./recover.js";
import type { AmbiguousSite } from "./scan-types.js";
import type { AnySetupResult, WorkspaceSetupResult } from "./setup.js";
import type { describeThrowSummary as describeThrowSummaryFn, notableSkips as notableSkipsFn } from "./throws.js";
import type { LoadedProject } from "./workspace-helpers.js";
import type { WorkspaceCheckResult } from "./workspace-run.js";
import type { WorkspaceProject } from "./workspaces.js";

export { EXIT, VERSION };

const EXIT_CODES_HELP = "Exit codes:\n  0 = ok\n  1 = check or command failed\n  2 = usage, config, or registry error";

function helpFooter(examples: string[]): string {
  return `\nExamples:\n${examples.map((e) => `  ${e}`).join("\n")}\n\n${EXIT_CODES_HELP}`;
}

export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const defaultIo: Io = {
  out: (t) => process.stdout.write(stripControls(t.endsWith("\n") ? t : `${t}\n`)),
  err: (t) => process.stderr.write(stripControls(t.endsWith("\n") ? t : `${t}\n`)),
};

class UsageError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "UsageError";
  }
}

interface JsonErrorPayload {
  type: string;
  message: string;
  details?: string[];
  workspace?: string;
  hint?: string;
  docs?: string;
}

function emitJson(io: Io, command: string, ok: boolean, data: object, compact = false): void {
  const payload = { schemaVersion: 1, cliVersion: VERSION, command, ok, ...data };
  io.out(compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
}

function emitJsonError(io: Io, command: string, error: JsonErrorPayload, extra: object = {}, compact = false): void {
  emitJson(
    io,
    command,
    false,
    {
      error: {
        type: error.type,
        message: error.message,
        details: error.details ?? [],
        ...(error.workspace !== undefined ? { workspace: error.workspace } : {}),
        ...(error.hint !== undefined ? { hint: error.hint } : {}),
        ...(error.docs !== undefined ? { docs: error.docs } : {}),
      },
      ...extra,
    },
    compact,
  );
}

function loc(s: { file: string; line: number | null }): string {
  return s.line === null ? s.file : `${s.file}:${s.line}`;
}

function fromRoot(dir: string, file: string): string {
  return dir === "." ? file : `${dir}/${file}`;
}

/** The `error.type` reported for a failure that stops a command (exit code 2). */
function errorType(err: unknown): string {
  if (!(err instanceof Error)) return "internal";
  switch (err.name) {
    case "UsageError":
      return "usage";
    case "ConfigError":
      return "config-invalid";
    case "RegistryError":
      return "registry-invalid";
    case "BoundaryError":
      return "outside-project";
    case "BaselineError":
      return "baseline-invalid";
    case "ManifestFileError":
    case "DiffSourceError": {
      const t = (err as { type?: unknown }).type;
      return typeof t === "string" ? t : "internal";
    }
    case "EventFileError":
      return "event-invalid";
    case "WorkspaceRootError":
      return "workspace-root";
    default:
      return "internal";
  }
}

function isFormatJsonArg(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--format=json") return true;
    if (arg === "--format" && argv[i + 1] === "json") return true;
  }
  return false;
}

type CheckFormat = "text" | "json" | "sarif" | "github";

function resolveCheckFormat(opts: { json?: boolean; format?: string }): CheckFormat {
  if (
    opts.format !== undefined &&
    opts.format !== "text" &&
    opts.format !== "json" &&
    opts.format !== "sarif" &&
    opts.format !== "github"
  ) {
    throw new UsageError('--format must be "text", "json", "sarif" or "github"');
  }
  if (opts.json && opts.format !== undefined && opts.format !== "json") {
    throw new UsageError(`--json cannot be used together with --format ${opts.format}`);
  }
  if (opts.format !== undefined) return opts.format;
  return opts.json ? "json" : "text";
}

/** Actionable recovery hint and release-pinned docs URL for a fatal CLI error (exit code 2). */
function errorAdvice(err: unknown, version: string, runner: string): { hint: string; docs: string } {
  const cmd = (sub: string) => formatCliCommand(runner, sub);
  switch (err instanceof Error ? err.name : "") {
    case "UsageError":
      return {
        hint: `Check the CLI flags and arguments with \`${cmd("--help")}\` (or \`${cmd("<command> --help")}\`).`,
        docs: docsUrl(version, "cli.md"),
      };
    case "ConfigError":
      return {
        hint: `Fix callsign.config.json (or check the CLI flags with \`${cmd("--help")}\`), then run \`${cmd("doctor")}\` to verify your setup.`,
        docs: docsUrl(version, "configuration.md"),
      };
    case "RegistryError":
      return {
        hint: `Run \`${cmd("recover")}\` (or \`git checkout -- .callsign/errors.json\`) to restore the registry without losing error codes.`,
        docs: docsUrl(version, "cli.md"),
      };
    case "BaselineError":
      return {
        hint: `Restore .callsign/baseline.json from git (\`git checkout -- .callsign/baseline.json\`) or rebuild it with \`${cmd("baseline")}\`.`,
        docs: docsUrl(version, "cli.md"),
      };
    case "BoundaryError":
      return {
        hint: "Use a path inside the project root (or pass `--cwd <dir>` to target that project) and re-run the command.",
        docs: docsUrl(version, "security.md"),
      };
    case "ManifestFileError":
      return {
        hint: `Check the manifest path or generate one with \`${cmd("manifest --release <version> --out <file>")}\`.`,
        docs: docsUrl(version, "cli.md"),
      };
    case "EventFileError":
      return {
        hint: `Pass a valid Sentry JSON event file (under 8 MB) to \`${cmd("context --event <file>")}\`, or pass an error code directly.`,
        docs: docsUrl(version, "cli.md"),
      };
    case "DiffSourceError":
      return {
        hint: `Pass a valid release version, manifest file path, git revision, or \`current\` to \`${cmd("diff <from> [to]")}\`.`,
        docs: docsUrl(version, "cli.md"),
      };
    case "WorkspaceRootError":
      return {
        hint: `Run the command inside a single workspace package using \`${cmd("--cwd <package dir> <command>")}\`.`,
        docs: docsUrl(version, "monorepos.md"),
      };
    default:
      return {
        hint: `Run \`${cmd("doctor")}\` to inspect your setup, or re-run with \`--json\` for full details.`,
        docs: docsUrl(version, "cli.md"),
      };
  }
}

export async function run(argv: string[], io: Io = defaultIo): Promise<number> {
  return withWorkspaceCache(async () => {
    let exitCode: number = EXIT.ok;
    const program = new Command();
    const jsonRequested = argv.includes("--json") || isFormatJsonArg(argv);
    const compactRequested = argv.includes("--compact");
    program
      .name("callsign")
      .description("Automatic, persistent error identifiers for humans and agents.")
      .version(VERSION)
      .option("--cwd <dir>", "project root", ".")
      .option("--json", "machine-readable output")
      .option("--compact", "emit single-line JSON without indentation (and deduplicated fixes on check)")
      .configureHelp({ showGlobalOptions: true })
      .showHelpAfterError("(run with --help for usage)")
      .addHelpText(
        "after",
        helpFooter(["callsign setup --namespace APP", "callsign check --fix", "callsign context APP-8F29C2A1 --json"]),
      )
      .exitOverride()
      // With --json, stdout is the contract: a usage error is reported as the JSON envelope, not as text on stderr.
      .configureOutput({ writeOut: (t) => io.out(t), writeErr: (t) => (jsonRequested ? undefined : io.err(t)) });

    const root = () => resolvePath(program.opts<{ cwd: string }>().cwd);
    const cliRunner = () => detectCliRunner(root()).runner;
    const listWorkspaceProjects = async (): Promise<WorkspaceProject[] | null> => {
      const r = root();
      if (!hasWorkspaceDeclaration(r)) return null;
      const { listProjects } = await import("./workspaces.js");
      return listProjects(r);
    };
    const wantsJson = (opts?: { json?: boolean }): boolean =>
      Boolean(program.opts<{ json?: boolean }>().json || opts?.json);
    const isCompact = () => Boolean(program.opts<{ compact?: boolean }>().compact);
    const emit = (command: string, ok: boolean, data: object) => emitJson(io, command, ok, data, isCompact());
    const emitError = (command: string, error: JsonErrorPayload, extra: object = {}) =>
      emitJsonError(io, command, error, extra, isCompact());
    /**
     * At a workspace root where packages have their own callsign.config.json, the
     * projects to run (each with its own namespace and registry); null otherwise,
     * for the plain single-project behavior.
     */
    const workspace = async (): Promise<LoadedProject[] | null> => {
      const projects = await listWorkspaceProjects();
      if (!projects) return null;
      const { loadProjects } = await import("./workspace-helpers.js");
      return loadProjects(projects);
    };
    const heading = (p: LoadedProject, first: boolean) =>
      io.out(`${first ? "" : "\n"}── ${p.dir === "." ? "workspace root" : p.dir} (${p.loaded.config.namespace})`);

    // Shared error handling: config/registry problems are exit code 2.
    const guard =
      <A extends unknown[]>(command: string, fn: (...args: A) => Promise<number>) =>
      async (...args: A) => {
        const opts = args.find((a) => a && typeof a === "object" && !Array.isArray(a) && !(a instanceof Command)) as
          | { json?: boolean; format?: string }
          | undefined;
        try {
          exitCode = await fn(...args);
        } catch (err) {
          const type = errorType(err);
          const details = (err as { details?: string[] }).details ?? [];
          const workspace = (err as { workspace?: string }).workspace;
          const { hint, docs } = errorAdvice(err, VERSION, cliRunner());
          if (wantsJson(opts) || opts?.format === "json") {
            emitError(command, { type, message: (err as Error).message, details, workspace, hint, docs });
          } else {
            io.err(`Callsign: ${(err as Error).message}`);
            for (const d of details) io.err(`  ${d}`);
            io.err(`  Hint: ${hint}`);
            io.err(`  Docs: ${docs}`);
          }
          exitCode = EXIT.error;
        }
      };

    program
      .command("init")
      .helpGroup("Setup and diagnostics")
      .description("Create callsign.config.json (if missing) and report what Callsign would identify")
      .option("--namespace <ns>", "identifier namespace, e.g. APP", "APP")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter(["callsign init --namespace BILLING", "callsign --cwd packages/api init --namespace API --json"]),
      )
      .action(
        guard("init", async (opts: { namespace: string; json?: boolean }) => {
          const { init } = await import("./project.js");
          const r = await init(root(), opts.namespace);
          if (wantsJson(opts)) {
            const summary: Partial<ScanSummary> = { ...r.summary };
            delete summary.sites;
            emit("init", r.summary.problems.length === 0, { ...r, summary });
          } else {
            const { describeThrowSummary } = await import("./throws.js");
            const runner = cliRunner();
            io.out("Callsign\n");
            io.out(
              r.configCreated ? `Created ${r.configPath} (namespace ${r.namespace})` : `Using existing ${r.configPath}`,
            );
            printLanguages(io, r.languages);
            printSummary(io, r.summary, describeThrowSummary);
            printAdvice(io, r.advice, runner);
            io.out(
              `\nRun \`${formatCliCommand(runner, "generate --dry-run")}\` to preview changes, then \`${formatCliCommand(runner, "generate")}\` to apply them.`,
            );
          }
          return r.summary.problems.length === 0 ? EXIT.ok : EXIT.failed;
        }),
      );

    program
      .command("setup")
      .helpGroup("Setup and diagnostics")
      .description(
        "Set up Callsign in one step: config, identifiers, a CI check and agent instructions, then list what is left",
      )
      .option("--namespace <ns>", "identifier namespace, e.g. APP (default: made from the package name)")
      .option("--ci <mode>", "auto (GitHub Actions workflow for a GitHub repository) or none", "auto")
      .option("--no-agents", "do not touch AGENTS.md or CLAUDE.md")
      .option("--single-project", "at a workspace root, treat the whole repository as one project")
      .option("--allow-unverified-runtime", "run generate even when a detected native language runtime is not verified")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter([
          "callsign setup --namespace APP",
          "callsign setup --ci none --no-agents",
          "callsign --cwd packages/api setup --namespace API",
        ]),
      )
      .action(
        guard(
          "setup",
          async (opts: {
            namespace?: string;
            ci: string;
            agents: boolean;
            singleProject?: boolean;
            allowUnverifiedRuntime?: boolean;
            json?: boolean;
          }) => {
            if (opts.ci !== "auto" && opts.ci !== "none") throw new UsageError('--ci must be "auto" or "none"');
            const { isWorkspaceSetupResult, setup } = await import("./setup.js");
            const r = await setup(root(), VERSION, {
              namespace: opts.namespace,
              ci: opts.ci,
              agents: opts.agents,
              singleProject: opts.singleProject,
              allowUnverifiedRuntime: opts.allowUnverifiedRuntime,
            });
            if (wantsJson(opts)) emit("setup", r.ok, r);
            else {
              const { describeThrowSummary } = await import("./throws.js");
              printSetup(io, r, describeThrowSummary, isWorkspaceSetupResult);
            }
            return r.ok ? EXIT.ok : EXIT.failed;
          },
        ),
      );

    program
      .command("scan")
      .helpGroup("Assign and validate")
      .description("Report supported error locations without modifying anything")
      .option(
        "--failures",
        "also report failure candidates: catch blocks, failed HTTP requests and 5xx responses that carry on after a failure (report only)",
      )
      .option(
        "--secondary",
        "with --failures, also list lower-priority candidates (failures that are surfaced or rethrown rather than swallowed)",
      )
      .option(
        "--expected",
        "with --failures, also list expected outcomes (normal control flow that only looks like a failure)",
      )
      .option("--json", "machine-readable output")
      .addHelpText("after", helpFooter(["callsign scan", "callsign scan --failures --json"]))
      .action(
        guard("scan", async (opts: { json?: boolean; failures?: boolean; expected?: boolean; secondary?: boolean }) => {
          if (opts.expected && !opts.failures) throw new UsageError("--expected needs --failures");
          if (opts.secondary && !opts.failures) throw new UsageError("--secondary needs --failures");
          const { scanSummary, scanWithFailures } = await import("./project.js");
          const ws = await workspace();
          if (ws) {
            const { describeProject, runInWorkspace } = await import("./workspace-helpers.js");
            const results = await runInWorkspace(ws, async (p) => {
              const { summary, failures } = opts.failures
                ? await scanWithFailures(p.loaded)
                : { summary: await scanSummary(p.loaded), failures: undefined };
              return {
                ...describeProject(p),
                ...summary,
                ...(failures ? { failures } : {}),
              };
            });
            const ok = results.every((r) => r.problems.length === 0);
            if (wantsJson(opts)) emit("scan", ok, { workspaces: results });
            else {
              const { describeThrowSummary, notableSkips } = await import("./throws.js");
              ws.forEach((p, i) => {
                const s = results[i]!;
                heading(p, i === 0);
                printSummary(io, s, describeThrowSummary);
                for (const site of s.sites)
                  io.out(
                    `  ${site.code ?? "(none)".padEnd(12)}  ${describe({ ...site, file: fromRoot(p.dir, site.file) })}`,
                  );
                printAmbiguous(io, s.ambiguous);
                printSkipped(io, s, notableSkips);
                if (s.failures) printFailures(io, s.failures, !!opts.expected, !!opts.secondary, p.dir);
              });
            }
            return ok ? EXIT.ok : EXIT.failed;
          }
          const { loadConfig } = await import("./config.js");
          const loaded = loadConfig(root());
          const { summary: s, failures } = opts.failures
            ? await scanWithFailures(loaded)
            : { summary: await scanSummary(loaded), failures: null };
          if (wantsJson(opts)) emit("scan", s.problems.length === 0, failures ? { ...s, failures } : s);
          else {
            const { describeThrowSummary, notableSkips } = await import("./throws.js");
            printSummary(io, s, describeThrowSummary);
            for (const site of s.sites) io.out(`  ${site.code ?? "(none)".padEnd(12)}  ${describe(site)}`);
            printAmbiguous(io, s.ambiguous);
            printSkipped(io, s, notableSkips);
            if (failures) printFailures(io, failures, !!opts.expected, !!opts.secondary);
          }
          return s.problems.length === 0 ? EXIT.ok : EXIT.failed;
        }),
      );

    program
      .command("annotate")
      .helpGroup("Assign and validate")
      .description(
        "Mark reviewed failure candidates with // callsign:failure comments: --plan writes a review file, --apply adds the accepted ones",
      )
      .option("--plan", "write a review file of failure candidates (changes no source)")
      .option("--apply", 'add a comment for each entry marked "accept" in the review file')
      .option("--dry-run", "with --apply, preview annotations without writing files")
      .option("--write", "deprecated alias (with --apply, files are written by default; use --dry-run to preview)")
      .option("--file <path>", "the review file", DEFAULT_PLAN)
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter(["callsign annotate --plan", "callsign annotate --apply", "callsign annotate --apply --dry-run"]),
      )
      .action(
        guard(
          "annotate",
          async (opts: {
            plan?: boolean;
            apply?: boolean;
            dryRun?: boolean;
            write?: boolean;
            file: string;
            json?: boolean;
          }) => {
            if (!!opts.plan === !!opts.apply) throw new UsageError("use exactly one of --plan or --apply");
            if (opts.dryRun && !opts.apply) throw new UsageError("--dry-run needs --apply");
            if (opts.write && !opts.apply) throw new UsageError("--write needs --apply");
            if (opts.dryRun && opts.write) throw new UsageError("--dry-run and --write cannot be used together");
            const runner = cliRunner();
            if (await listWorkspaceProjects()) {
              const { WorkspaceRootError } = await import("./workspace-helpers.js");
              throw new WorkspaceRootError(
                "annotate works on one project at a time; run it inside one package of the workspace",
                [formatCliCommand(runner, `--cwd <package dir> annotate ${opts.plan ? "--plan" : "--apply"}`)],
              );
            }
            const [{ applyPlan, planAnnotations, readPlan, writePlan }, { resolveInside }, { loadConfig }] =
              await Promise.all([import("./annotate.js"), import("./boundary.js"), import("./config.js")]);
            const loaded = loadConfig(root());
            if (opts.plan) {
              const abs = resolveInside(loaded.root, opts.file, "--file");
              const existing = existsSync(abs) ? readPlan(abs) : null;
              const r = await planAnnotations(loaded, existing);
              writePlan(loaded, opts.file, r.plan);
              const counts = {
                entries: r.plan.entries.length,
                pending: r.plan.entries.filter((e) => e.decision === "pending").length,
                accepted: r.plan.entries.filter((e) => e.decision === "accept").length,
                rejected: r.plan.entries.filter((e) => e.decision === "reject").length,
              };
              if (wantsJson(opts))
                emit("annotate", true, {
                  mode: "plan",
                  file: opts.file,
                  ...counts,
                  skippedExperimental: r.skippedExperimental,
                  skippedUnsupported: r.skippedUnsupported,
                  alreadyMarked: r.alreadyMarked,
                });
              else {
                io.out(
                  `Wrote ${opts.file}: ${counts.entries} entries (${counts.pending} to review, ${counts.accepted} accepted, ${counts.rejected} rejected). No source changed.`,
                );
                const skippedParts: string[] = [];
                if (r.alreadyMarked > 0) skippedParts.push(`${r.alreadyMarked} already marked`);
                if (r.skippedExperimental > 0) skippedParts.push(`${r.skippedExperimental} experimental skipped`);
                if (r.skippedUnsupported > 0) skippedParts.push(`${r.skippedUnsupported} unsupported skipped`);
                if (skippedParts.length > 0) io.out(`Skipped from plan: ${skippedParts.join(", ")}.`);
                io.out(
                  `Review each entry: set "decision" to "accept" or "reject" (optionally set "intent" to "user-facing" or "internal", and edit "label"), then run \`${formatCliCommand(runner, "annotate --apply")}\`.`,
                );
              }
              return EXIT.ok;
            }
            const write = !opts.dryRun;
            const r = applyPlan(loaded, readPlan(resolveInside(loaded.root, opts.file, "--file")), write);
            const skipped = r.outcomes.filter((o) => o.status === "skipped").length;
            const ok = skipped === 0;
            if (wantsJson(opts))
              emit("annotate", ok, {
                mode: "apply",
                write,
                dryRun: !!opts.dryRun,
                pending: r.pending,
                rejected: r.rejected,
                outcomes: r.outcomes,
              });
            else {
              for (const o of r.outcomes)
                io.out(
                  `  ${o.status === "skipped" ? `skipped (${o.reason})` : o.status}  ${o.file}:${o.line}  ${o.label}`,
                );
              io.out(
                `${write ? "Annotated" : "Would annotate"} ${r.outcomes.length - skipped}, skipped ${skipped}, ${r.pending} still pending.`,
              );
              if (!write && r.outcomes.length - skipped > 0)
                io.out(
                  `Dry run: nothing was written. Re-run \`${formatCliCommand(runner, "annotate --apply")}\` without \`--dry-run\` to apply, then run \`${formatCliCommand(runner, "generate")}\` and \`${formatCliCommand(runner, "exposure")}\`.`,
                );
              if (write && r.written)
                io.out(
                  `Next: run \`${formatCliCommand(runner, "generate")}\` to assign codes to the new marks, then \`${formatCliCommand(runner, "exposure")}\` to verify code references.`,
                );
            }
            return ok ? EXIT.ok : EXIT.failed;
          },
        ),
      );

    program
      .command("generate")
      .helpGroup("Assign and validate")
      .description("Assign identifiers to unidentified errors and update the registry")
      .argument("[paths...]", "only instrument specific files or directories")
      .option("--staged", "only instrument files staged in the git index")
      .option("--dry-run", "show what would change without writing files (the codes shown are provisional previews)")
      .option("--fix-duplicates", "give copies of a duplicated identifier new identifiers when the original is clear")
      .option("--fix-reused", "give errors that carry a retired code of a different error a new identifier")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter([
          "callsign generate --dry-run",
          "callsign generate",
          "callsign generate --fix-duplicates --fix-reused",
        ]),
      )
      .action(
        guard(
          "generate",
          async (
            paths: string[],
            opts: { staged?: boolean; dryRun?: boolean; fixDuplicates?: boolean; fixReused?: boolean; json?: boolean },
          ) => {
            if (opts.staged && paths.length > 0) throw new UsageError("--staged cannot be used with positional paths");
            const genOpts = {
              dryRun: opts.dryRun,
              fixDuplicates: opts.fixDuplicates,
              fixReused: opts.fixReused,
              staged: opts.staged,
              ...(paths.length > 0 ? { paths } : {}),
            };
            const generated = (r: GenerateResult) =>
              r.problems.length === 0 &&
              r.duplicates.length === 0 &&
              r.skipped.length === 0 &&
              r.invalid.length === 0 &&
              r.reused.length === 0;
            const runner = cliRunner();
            const ws = await workspace();
            if (ws) {
              const { generateWorkspace } = await import("./workspace-run.js");
              const results = await generateWorkspace(ws, { workspaceRoot: root(), ...genOpts });
              const ok = results.every((r) => r.ok);
              if (wantsJson(opts)) emit("generate", ok, { workspaces: results });
              else {
                const { describeThrowSummary } = await import("./throws.js");
                ws.forEach((p, i) => {
                  heading(p, i === 0);
                  printGenerate(io, results[i]!, describeThrowSummary, runner);
                });
              }
              return ok ? EXIT.ok : EXIT.failed;
            }
            const [{ generate }, { loadConfig }] = await Promise.all([import("./generate.js"), import("./config.js")]);
            const r = await generate(loadConfig(root()), genOpts);
            const ok = generated(r);
            if (wantsJson(opts)) emit("generate", ok, r);
            else {
              const { describeThrowSummary } = await import("./throws.js");
              printGenerate(io, r, describeThrowSummary, runner);
            }
            return ok ? EXIT.ok : EXIT.failed;
          },
        ),
      );

    program
      .command("check")
      .helpGroup("Assign and validate")
      .description("Validate identifiers and registry (read-only unless --fix); exits 1 on failure")
      .argument("[paths...]", "only report issues in specific files or directories")
      .option("--changed [base]", "only report issues in files changed since a git revision (default: HEAD)")
      .option("--staged", "only report issues in files staged in the git index")
      .option(
        "--base <ref>",
        "also compare the registry history with a git revision (the merge base with HEAD): fail if codes were removed, retired records rewritten or identifiers replaced",
      )
      .option("--allow-identifier-changes", "with --base: accept a deliberate replacement of an error's code")
      .option(
        "--strict",
        'also fail on every ambiguous location (errors Callsign cannot prove), like "enforcement": "strict"',
      )
      .option(
        "--baseline",
        'also fail on ambiguous locations not recorded by `callsign baseline`, like "enforcement": "baseline"',
      )
      .option(
        "--fix",
        "apply safe automatic fixes (recover --from <base>, generate, baseline --prune), then check again",
      )
      .option("--write", "alias for --fix")
      .option("--unsafe", "with --fix: also replace fixable duplicate identifiers and reused retired codes")
      .option(
        "--dry-run",
        "with --fix: preview planned fixes without writing files (codes shown are provisional previews)",
      )
      .option("--max-issues <n>", "maximum number of issues to include in JSON output")
      .option("--format <format>", "output format: text, json, sarif or github")
      .option("--sarif-file <path>", "also write a SARIF 2.1.0 report to a project-relative file")
      .option("--json", "machine-readable output (alias for --format json)")
      .addHelpText(
        "after",
        helpFooter(["callsign check", "callsign check --base origin/main --json", "callsign check --fix"]),
      )
      .action(
        guard(
          "check",
          async (
            paths: string[],
            opts: {
              changed?: string | true;
              staged?: boolean;
              base?: string;
              allowIdentifierChanges?: boolean;
              strict?: boolean;
              baseline?: boolean;
              fix?: boolean;
              write?: boolean;
              unsafe?: boolean;
              dryRun?: boolean;
              maxIssues?: string;
              format?: string;
              sarifFile?: string;
              json?: boolean;
            },
          ) => {
            const fix = Boolean(opts.fix || opts.write);
            if (opts.allowIdentifierChanges && opts.base === undefined)
              throw new UsageError("--allow-identifier-changes needs --base");
            if (opts.strict && opts.baseline) throw new UsageError("--strict and --baseline cannot be used together");
            if (opts.unsafe && !fix) throw new UsageError("--unsafe needs --fix");
            if (opts.dryRun && !fix) throw new UsageError("--dry-run needs --fix");
            if (opts.staged && opts.changed !== undefined)
              throw new UsageError("--staged and --changed cannot be used together");
            if (opts.staged && paths.length > 0) throw new UsageError("--staged cannot be used with positional paths");
            if (opts.changed !== undefined && paths.length > 0)
              throw new UsageError("--changed cannot be used with positional paths");
            if (fix && opts.changed !== undefined) throw new UsageError("--fix cannot be used with --changed");
            if (fix && opts.staged) throw new UsageError("--fix cannot be used with --staged");
            if (fix && paths.length > 0) throw new UsageError("--fix cannot be used with positional paths");
            let maxIssues: number | undefined;
            if (opts.maxIssues !== undefined) {
              const parsed = Number(opts.maxIssues);
              if (!/^\d+$/.test(opts.maxIssues.trim()) || !Number.isSafeInteger(parsed) || parsed < 1) {
                throw new UsageError("--max-issues must be a positive integer");
              }
              maxIssues = parsed;
            }
            const format = resolveCheckFormat({ json: wantsJson(opts), format: opts.format });
            let sarifPath: string | undefined;
            if (opts.sarifFile !== undefined) {
              if (!opts.sarifFile.trim()) throw new UsageError("--sarif-file must not be empty");
              const { BoundaryError, resolveInside } = await import("./boundary.js");
              sarifPath = resolveInside(root(), opts.sarifFile, "--sarif-file");
              if (sarifPath === root())
                throw new BoundaryError(
                  `--sarif-file must be a file path inside the project root, got ${opts.sarifFile}`,
                );
            }
            const enforcement = opts.strict ? "strict" : opts.baseline ? "baseline" : undefined;
            const runner = cliRunner();
            const emitCheckOutput = async (
              r: CheckResult | WorkspaceCheckResult,
              formatJson: () => object,
              printText: (describeThrowSummary: typeof describeThrowSummaryFn) => void,
            ): Promise<number> => {
              const sarifJson =
                format === "sarif" || sarifPath !== undefined
                  ? JSON.stringify((await import("./sarif.js")).formatSarif(r, { version: VERSION }), null, 2)
                  : undefined;
              if (sarifPath !== undefined && sarifJson !== undefined) {
                mkdirSync(dirname(sarifPath), { recursive: true });
                writeFileSync(sarifPath, `${sarifJson}\n`);
              }
              if (format === "json") emit("check", r.ok, formatJson());
              else if (format === "sarif") io.out(sarifJson!);
              else if (format === "github") {
                const { formatGithub } = await import("./github.js");
                const output = formatGithub(r, { root: root() });
                if (output) io.out(output);
              } else {
                const { describeThrowSummary } = await import("./throws.js");
                printText(describeThrowSummary);
              }
              return r.ok ? EXIT.ok : EXIT.failed;
            };
            const ws = await workspace();
            if (ws) {
              const { checkWorkspace, checkWorkspaceAndFix, formatWorkspaceCheckJson } = await import(
                "./workspace-run.js"
              );
              const r = fix
                ? await checkWorkspaceAndFix(ws, {
                    enforcement,
                    base: opts.base,
                    allowIdentifierChanges: opts.allowIdentifierChanges,
                    unsafe: opts.unsafe,
                    dryRun: opts.dryRun,
                  })
                : await checkWorkspace(ws, {
                    workspaceRoot: root(),
                    changed: opts.changed,
                    staged: opts.staged,
                    ...(paths.length > 0 ? { paths } : {}),
                    enforcement,
                    base: opts.base,
                    allowIdentifierChanges: opts.allowIdentifierChanges,
                  });
              return emitCheckOutput(
                r,
                () => formatWorkspaceCheckJson(r, { compact: isCompact(), maxIssues }),
                (describeThrowSummary) => printWorkspaceCheck(io, r, describeThrowSummary, runner),
              );
            }
            const [{ check, checkAndFix, formatCheckJson }, { loadConfig }] = await Promise.all([
              import("./check.js"),
              import("./config.js"),
            ]);
            const r = fix
              ? await checkAndFix(loadConfig(root()), {
                  enforcement,
                  base: opts.base,
                  allowIdentifierChanges: opts.allowIdentifierChanges,
                  unsafe: opts.unsafe,
                  dryRun: opts.dryRun,
                })
              : await check(loadConfig(root()), {
                  changed: opts.changed,
                  staged: opts.staged,
                  ...(paths.length > 0 ? { paths } : {}),
                  enforcement,
                  base: opts.base,
                  allowIdentifierChanges: opts.allowIdentifierChanges,
                });
            return emitCheckOutput(
              r,
              () => formatCheckJson(r, { compact: isCompact(), maxIssues }),
              (describeThrowSummary) => printCheck(io, r, describeThrowSummary, runner),
            );
          },
        ),
      );

    program
      .command("baseline")
      .helpGroup("Assign and validate")
      .description("Record existing ambiguous locations so baseline enforcement only fails on new ones")
      .option("--prune", "only remove entries that no longer match (never add new ones)")
      .option("--dry-run", "show what would change without writing the file")
      .option("--json", "machine-readable output")
      .addHelpText("after", helpFooter(["callsign baseline", "callsign baseline --prune --dry-run"]))
      .action(
        guard("baseline", async (opts: { prune?: boolean; dryRun?: boolean; json?: boolean }) => {
          const ws = await workspace();
          if (ws) {
            const { baselineWorkspace } = await import("./workspace-run.js");
            const results = await baselineWorkspace(ws, { prune: opts.prune, dryRun: opts.dryRun });
            if (wantsJson(opts)) emit("baseline", true, { workspaces: results });
            else
              ws.forEach((p, i) => {
                heading(p, i === 0);
                printBaseline(io, results[i]!);
              });
            return EXIT.ok;
          }
          const [{ updateBaseline }, { loadConfig }] = await Promise.all([
            import("./baseline.js"),
            import("./config.js"),
          ]);
          const r = await updateBaseline(loadConfig(root()), { prune: opts.prune, dryRun: opts.dryRun });
          if (wantsJson(opts)) emit("baseline", true, r);
          else printBaseline(io, r);
          return EXIT.ok;
        }),
      );

    program
      .command("recover")
      .helpGroup("Assign and validate")
      .description("Rebuild the registry from git history and release manifests without losing a code")
      .option(
        "--from <ref>",
        "a git revision whose registry is authoritative for the codes it holds (repeatable)",
        (v: string, prev: string[]) => [...prev, v],
        [] as string[],
      )
      .option("--history", "also read the registry at every commit that changed it")
      .option("--max-commits <n>", "with --history: how many commits to read (default 500)", (v: string) =>
        Number.parseInt(v, 10),
      )
      .option("--dry-run", "show what would be recovered without writing anything")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter([
          "callsign recover --dry-run",
          "callsign recover --from origin/main",
          "callsign recover --history --max-commits 200",
        ]),
      )
      .action(
        guard(
          "recover",
          async (opts: {
            from: string[];
            history?: boolean;
            maxCommits?: number;
            dryRun?: boolean;
            json?: boolean;
          }) => {
            if (opts.maxCommits !== undefined && !(opts.maxCommits >= 1))
              throw new UsageError("--max-commits must be a positive number");
            const options = {
              from: opts.from,
              history: opts.history,
              maxCommits: opts.maxCommits,
              dryRun: opts.dryRun,
            };
            const runner = cliRunner();
            const { recover } = await import("./recover.js");
            const ws = await workspace();
            if (ws) {
              const { describeProject, runInWorkspace } = await import("./workspace-helpers.js");
              const results = await runInWorkspace(ws, async (p) => ({
                ...describeProject(p),
                ...(await recover(p.loaded, options)),
              }));
              const ok = results.every((r) => r.problems.length === 0 && r.failures.length === 0);
              if (wantsJson(opts)) emit("recover", ok, { workspaces: results });
              else
                ws.forEach((p, i) => {
                  heading(p, i === 0);
                  printRecover(io, results[i]!, runner);
                });
              return ok ? EXIT.ok : EXIT.failed;
            }
            const { loadConfig } = await import("./config.js");
            const r = await recover(loadConfig(root()), options);
            const ok = r.problems.length === 0 && r.failures.length === 0;
            if (wantsJson(opts)) emit("recover", ok, r);
            else printRecover(io, r, runner);
            return ok ? EXIT.ok : EXIT.failed;
          },
        ),
      );

    program
      .command("inspect")
      .helpGroup("Inspect and release")
      .description("Show the registered definition and current source location of an identifier")
      .argument("<code>", "error identifier, e.g. APP-8F29C2A1")
      .option("--manifest <file|release>", "show where the error was in an older release, from its manifest")
      .option("--release <file|release>", "alias for --manifest")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter(["callsign inspect APP-8F29C2A1", "callsign inspect APP-8F29C2A1 --release 1.2.0 --json"]),
      )
      .action(
        guard("inspect", async (rawCode: string, opts: { manifest?: string; release?: string; json?: boolean }) => {
          if (opts.manifest !== undefined && opts.release !== undefined && opts.manifest !== opts.release) {
            throw new UsageError("Cannot pass both --manifest and --release with different values");
          }
          const [{ isValidCode }, { hasRegistry, inspect, inspectRelease }] = await Promise.all([
            import("./ids.js"),
            import("./project.js"),
          ]);
          const manifestRef = opts.manifest ?? opts.release;
          const code = rawCode.trim().toUpperCase();
          const ws = await workspace();
          // In a workspace, the namespace says which project the code belongs to (and the registry, when
          // several projects share a namespace).
          const owner = ws ? await ownerOf(ws, code) : undefined;
          const loaded = owner?.loaded ?? (ws ? undefined : (await import("./config.js")).loadConfig(root()));
          const project = owner ? { workspace: owner.dir } : {};
          const json = wantsJson(opts);
          const fail = (type: string, message: string, extra: object = {}) => {
            if (json) emitError("inspect", { type, message }, extra);
            else io.err(message);
            return EXIT.failed;
          };
          if (!isValidCode(code)) {
            const ns = loaded?.config.namespace ?? ws?.[0]?.loaded.config.namespace ?? "APP";
            return fail("invalid-identifier", `${rawCode} is not a valid identifier (expected ${ns}-XXXXXXXX)`);
          }
          if (ws && !owner) {
            const known = ws.map((p) => `${p.loaded.config.namespace} (${p.dir})`).join(", ");
            return fail(
              "not-found",
              `No project in this workspace uses the namespace of ${code}. Namespaces: ${known}`,
            );
          }
          const active = loaded!;
          const runner = cliRunner();
          if (manifestRef !== undefined) {
            const { result: rr, manifest: m } = await inspectRelease(active, code, manifestRef);
            if (!rr)
              return fail("not-in-manifest", `${code} is not in the manifest for release ${m.release} (${m.path})`, {
                manifest: m,
              });
            if (json) emit("inspect", true, { ...project, ...rr });
            else printReleaseInspect(io, rr, runner);
            return EXIT.ok;
          }
          const r = await inspect(active, code);
          if (!r) {
            if (!hasRegistry(active)) {
              const regFile = owner
                ? fromRoot(owner.dir, normalizeRelPosix(active.config.registry))
                : normalizeRelPosix(active.config.registry);
              return fail(
                "not-found",
                `Registry file ${regFile} does not exist${owner ? ` (in ${owner.dir})` : ""}. Run \`${formatCliCommand(runner, "generate")}\` to create it (or \`${formatCliCommand(runner, "recover")}\` if it was deleted).`,
                { ...project, registryMissing: true },
              );
            }
            return fail("not-found", `${code} is not in the registry${owner ? ` of ${owner.dir}` : ""}`, project);
          }
          if (json) emit("inspect", true, { ...project, ...r });
          else {
            if (owner) io.out(`Project: ${owner.dir === "." ? "workspace root" : owner.dir}`);
            printInspect(io, r, runner);
          }
          return EXIT.ok;
        }),
      );

    program
      .command("exposure")
      .helpGroup("Inspect and release")
      .description(
        "Report whether failure annotations (// callsign:failure) have their code written in their function; exits 1 on violations or parse errors",
      )
      .option("--json", "machine-readable output")
      .addHelpText("after", helpFooter(["callsign exposure", "callsign exposure --json"]))
      .action(
        guard("exposure", async (opts: { json?: boolean }) => {
          const { exposureReport } = await import("./exposure.js");
          const exposureOk = (r: ExposureReport) => r.problems.length === 0 && r.summary.violations === 0;
          const ws = await workspace();
          if (ws) {
            const { describeProject, runInWorkspace } = await import("./workspace-helpers.js");
            const results = await runInWorkspace(ws, async (p) => ({
              ...describeProject(p),
              ...(await exposureReport(p.loaded)),
            }));
            const ok = results.every(exposureOk);
            if (wantsJson(opts)) emit("exposure", ok, { workspaces: results });
            else
              ws.forEach((p, i) => {
                heading(p, i === 0);
                printExposure(io, results[i]!);
              });
            return ok ? EXIT.ok : EXIT.failed;
          }
          const { loadConfig } = await import("./config.js");
          const report = await exposureReport(loadConfig(root()));
          const ok = exposureOk(report);
          if (wantsJson(opts)) emit("exposure", ok, { ...report });
          else printExposure(io, report);
          return ok ? EXIT.ok : EXIT.failed;
        }),
      );

    program
      .command("context")
      .helpGroup("Inspect and release")
      .description(
        "Everything needed to debug one or more codes: location, source, history, release and (optionally) a telemetry event",
      )
      .argument("[codes...]", "one or more error identifiers, e.g. APP-8F29C2A1 (read from the event when omitted)")
      .option("--event <file>", "a telemetry event as JSON (`-` reads stdin): supplies the code and release")
      .option("--release <file|release>", "the release the failure came from, if not in the event")
      .option("--manifest <file|release>", "alias for --release")
      .option("--lines <n>", "lines of source on each side of the location", "8")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter([
          "callsign context APP-8F29C2A1",
          "callsign context --event sentry-event.json --json",
          "callsign context APP-8F29C2A1 APP-1234ABCD --lines 12",
        ]),
      )
      .action(
        guard(
          "context",
          async (
            rawCodes: string[],
            opts: { event?: string; release?: string; manifest?: string; lines: string; json?: boolean },
          ) => {
            if (opts.release !== undefined && opts.manifest !== undefined && opts.release !== opts.manifest) {
              throw new UsageError("Cannot pass both --release and --manifest with different values");
            }
            const releaseRef = opts.release ?? opts.manifest;
            const radius = Number(opts.lines);
            if (!Number.isInteger(radius) || radius < 0 || radius > 200)
              throw new UsageError("--lines must be a whole number from 0 to 200");
            if (opts.event !== undefined && rawCodes.length >= 2) {
              throw new UsageError("Cannot combine --event with multiple error identifiers");
            }
            const json = wantsJson(opts);
            const [{ context, eventCode, parseEvent, readEventFile }, { isValidCode }] = await Promise.all([
              import("./context.js"),
              import("./ids.js"),
            ]);
            const event =
              opts.event === undefined
                ? undefined
                : parseEvent(readEventFile(opts.event === "-" ? 0 : resolvePath(root(), opts.event)));
            const runner = cliRunner();
            const ws = await workspace();
            const attributeWorkspaceError = ws
              ? (await import("./workspace-helpers.js")).attributeWorkspaceError
              : null;
            const singleLoaded = ws ? undefined : (await import("./config.js")).loadConfig(root());

            const lookupOne = async (
              rawCode: string,
              ev?: Record<string, unknown>,
            ): Promise<
              | { ok: true; workspace?: string; result: ContextResult }
              | { ok: false; code: string; error: { type: string; message: string } }
            > => {
              if (rawCode.trim() === "") {
                return {
                  ok: false,
                  code: "",
                  error: {
                    type: "invalid-identifier",
                    message: "The identifier argument is empty (expected a code such as APP-8F29C2A1)",
                  },
                };
              }
              const code = rawCode.trim().toUpperCase();
              const owner = ws ? await ownerOf(ws, code) : undefined;
              const loaded = owner?.loaded ?? singleLoaded;
              if (!isValidCode(code)) {
                const ns = loaded?.config.namespace ?? ws?.[0]?.loaded.config.namespace ?? "APP";
                return {
                  ok: false,
                  code,
                  error: {
                    type: "invalid-identifier",
                    message: `${code} is not a valid identifier (expected ${ns}-XXXXXXXX)`,
                  },
                };
              }
              if (ws && !owner) {
                return {
                  ok: false,
                  code,
                  error: { type: "not-found", message: `No project in this workspace uses the namespace of ${code}` },
                };
              }
              let r: ContextResult | null;
              try {
                r = await context(loaded!, code, { release: releaseRef, event: ev, radius });
              } catch (err) {
                throw owner && attributeWorkspaceError ? attributeWorkspaceError(owner.dir, err) : err;
              }
              if (!r) {
                return {
                  ok: false,
                  code,
                  error: {
                    type: "not-found",
                    message: `${code} is not in the registry${owner ? ` of ${owner.dir}` : ""}. It may belong to another project (check the namespace prefix) or was never registered.`,
                  },
                };
              }
              return { ok: true, ...(owner ? { workspace: owner.dir } : {}), result: r };
            };

            if (rawCodes.length >= 2) {
              const settled: Awaited<ReturnType<typeof lookupOne>>[] = [];
              for (const raw of rawCodes) settled.push(await lookupOne(raw));
              const ok = settled.every((item) => item.ok);
              if (json) {
                const results = settled.map((item) =>
                  item.ok
                    ? { ...(item.workspace ? { workspace: item.workspace } : {}), ...item.result }
                    : { code: item.code, ok: false, error: item.error },
                );
                emit("context", ok, { count: results.length, results });
              } else {
                settled.forEach((item, i) => {
                  if (i > 0) io.out("\n---\n");
                  if (item.ok) printContext(io, item.result, runner);
                  else io.err(item.error.message);
                });
              }
              return ok ? EXIT.ok : EXIT.failed;
            }

            const rawCode = rawCodes[0];
            const fail = (type: string, message: string) => {
              if (json) emitError("context", { type, message });
              else io.err(message);
              return EXIT.failed;
            };
            // An empty identifier argument is a bad argument, not a missing code: do not blame the event for it.
            if (rawCode !== undefined && rawCode.trim() === "") {
              return fail(
                "invalid-identifier",
                "The identifier argument is empty (expected a code such as APP-8F29C2A1)",
              );
            }
            const resolved = rawCode ?? (event ? eventCode(event) : null) ?? "";
            if (resolved.trim() === "") {
              return fail(
                "no-code",
                event
                  ? "The event has no callsign.code field or tag, so it did not come from a registered error. Read its stack trace instead."
                  : "Give a code or an --event file.",
              );
            }
            const one = await lookupOne(resolved, event);
            if (!one.ok) return fail(one.error.type, one.error.message);
            if (json) emit("context", true, { ...(one.workspace ? { workspace: one.workspace } : {}), ...one.result });
            else printContext(io, one.result, runner);
            return EXIT.ok;
          },
        ),
      );

    program
      .command("list")
      .helpGroup("Inspect and release")
      .description("List registered identifiers")
      .option("--status <status>", "active or retired")
      .option("--file <path>", "only entries whose file starts with this path")
      .option("--search <text>", "case-insensitive substring match across code, file, symbol, kind and message")
      .option("--symbol <name>", "case-insensitive substring match on enclosing symbol")
      .option("--kind <name>", "exact case-insensitive match on error kind")
      .option("--limit <n>", "maximum number of entries to return")
      .option("--verbose", "include error kind and message in text output")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter([
          "callsign list --status active",
          "callsign list --search payment --verbose",
          "callsign list --file src/billing/ --json",
        ]),
      )
      .action(
        guard(
          "list",
          async (opts: {
            status?: string;
            file?: string;
            search?: string;
            symbol?: string;
            kind?: string;
            limit?: string;
            verbose?: boolean;
            json?: boolean;
          }) => {
            if (opts.status && opts.status !== "active" && opts.status !== "retired") {
              throw new UsageError(`--status must be "active" or "retired"`);
            }
            let limit: number | undefined;
            if (opts.limit !== undefined) {
              const parsed = Number(opts.limit);
              if (!/^\d+$/.test(opts.limit.trim()) || !Number.isSafeInteger(parsed) || parsed < 1) {
                throw new UsageError("--limit must be a positive integer");
              }
              limit = parsed;
            }
            const filter = {
              status: opts.status as "active" | "retired" | undefined,
              file: opts.file,
              search: opts.search,
              symbol: opts.symbol,
              kind: opts.kind,
              limit,
            };
            const { list } = await import("./list.js");
            const ws = await workspace();
            // In a workspace, `file` stays relative to its project and `workspace` names the project.
            const entries: (ListEntry & { workspace?: string })[] = ws
              ? await (async () => {
                  const { attributeWorkspaceError } = await import("./workspace-helpers.js");
                  const prefix =
                    filter.file === undefined ? undefined : filter.file.replace(/\\/g, "/").replace(/^\.\//, "");
                  const search =
                    filter.search === undefined || filter.search.length === 0 ? undefined : filter.search.toLowerCase();
                  const all = ws.flatMap((p) => {
                    try {
                      return list(p.loaded, { status: filter.status, symbol: filter.symbol, kind: filter.kind })
                        .filter((e) => prefix === undefined || fromRoot(p.dir, e.file).startsWith(prefix))
                        .filter(
                          (e) =>
                            search === undefined ||
                            [e.code, fromRoot(p.dir, e.file), e.symbol, e.kind, e.message].some(
                              (v) => typeof v === "string" && v.toLowerCase().includes(search),
                            ),
                        )
                        .map((e) => ({ ...e, workspace: p.dir }));
                    } catch (err) {
                      throw attributeWorkspaceError(p.dir, err);
                    }
                  });
                  return limit === undefined ? all : all.slice(0, limit);
                })()
              : list((await import("./config.js")).loadConfig(root()), filter);
            if (wantsJson(opts)) emit("list", true, { count: entries.length, errors: entries });
            else if (entries.length === 0) io.out("No registered errors.");
            else
              for (const e of entries) {
                const file = e.workspace === undefined ? e.file : fromRoot(e.workspace, e.file);
                const base = `${e.code}  ${e.status.padEnd(7)}  ${file}${e.symbol ? ` (${e.symbol})` : ""}`;
                if (opts.verbose) {
                  const details = [e.kind, e.message].filter((v): v is string => v !== null && v.length > 0).join(": ");
                  io.out(details ? `${base}  ${details}` : base);
                } else {
                  io.out(base);
                }
              }
            return EXIT.ok;
          },
        ),
      );

    program
      .command("manifest")
      .helpGroup("Inspect and release")
      .description("Write a release manifest of identifiers and their source locations")
      .requiredOption("--release <version>", "release version or tag, e.g. 1.2.0")
      .option("--out <file>", "write to a file instead of stdout")
      .option("--json", "machine-readable output")
      .addHelpText(
        "after",
        helpFooter([
          "callsign manifest --release 1.2.0",
          "callsign manifest --release 1.2.0 --out .callsign/manifests/1.2.0.json",
        ]),
      )
      .action(
        guard("manifest", async (opts: { release: string; out?: string; json?: boolean }) => {
          const json = wantsJson(opts);
          if (await listWorkspaceProjects()) {
            const { WorkspaceRootError } = await import("./workspace-helpers.js");
            throw new WorkspaceRootError(
              "manifest describes one project's release; run it in the package being released",
              [
                formatCliCommand(
                  cliRunner(),
                  `--cwd <package dir> manifest --release ${opts.release} --out callsign-manifest-${opts.release}.json`,
                ),
              ],
            );
          }
          const [{ ManifestError, manifest }, { loadConfig }] = await Promise.all([
            import("./manifests.js"),
            import("./config.js"),
          ]);
          let m: Awaited<ReturnType<typeof manifest>>;
          try {
            m = await manifest(loadConfig(root()), opts.release);
          } catch (err) {
            if (!(err instanceof ManifestError)) throw err;
            if (json) {
              emitError("manifest", { type: "registry-inconsistent", message: err.message }, { issues: err.issues });
            } else {
              io.err(err.message);
              for (const i of err.issues) {
                io.err(`  ${i.file ? `${i.file}${i.line ? `:${i.line}` : ""}: ` : ""}${i.message}`);
                io.err(`    Fix: ${i.fix.instructions}`);
              }
            }
            return EXIT.failed;
          }
          const body = JSON.stringify(m, null, 2) + "\n";
          if (opts.out) {
            const { resolveInside } = await import("./boundary.js");
            const outPath = resolveInside(root(), opts.out, "--out");
            mkdirSync(dirname(outPath), { recursive: true });
            writeFileSync(outPath, body);
            if (json) emit("manifest", true, { path: opts.out, errors: Object.keys(m.errors).length });
            else io.out(`Wrote ${opts.out} (${Object.keys(m.errors).length} errors, release ${m.release})`);
          } else if (json) {
            emit("manifest", true, { manifest: m });
          } else {
            io.out(body);
          }
          return EXIT.ok;
        }),
      );

    program
      .command("diff")
      .helpGroup("Inspect and release")
      .description(
        "Show error identifiers added, retired, relocated or modified between two releases, git revisions or the working tree",
      )
      .argument("<from>", 'release manifest (file or version), git revision, or "current"')
      .argument("[to]", "same choices as <from>", CURRENT)
      .option("--markdown", "GitHub-flavored Markdown, e.g. for a pull request comment")
      .option("--json", "machine-readable output")
      .addHelpText("after", helpFooter(["callsign diff origin/main", "callsign diff 1.1.0 1.2.0 --markdown"]))
      .action(
        guard("diff", async (from: string, to: string, opts: { markdown?: boolean; json?: boolean }) => {
          const json = wantsJson(opts);
          if (opts.markdown && json) {
            throw new UsageError("--markdown and --json cannot be used together");
          }
          const { diff, formatMarkdown, formatText, formatWorkspaceMarkdown } = await import("./diff.js");
          const ws = await workspace();
          if (ws) {
            const { diffWorkspace } = await import("./workspace-run.js");
            const results = diffWorkspace(root(), ws, from, to);
            if (json) emit("diff", true, { workspaces: results });
            else if (opts.markdown) io.out(formatWorkspaceMarkdown(results));
            else
              ws.forEach((p, i) => {
                const r = results[i]!;
                heading(p, i === 0);
                io.out("skipped" in r ? `Skipped: ${r.skipped.message}` : formatText(r));
              });
            return EXIT.ok;
          }
          const { loadConfig } = await import("./config.js");
          const r = diff(loadConfig(root()), from, to);
          if (json) emit("diff", true, r);
          else io.out(opts.markdown ? formatMarkdown(r) : formatText(r));
          return EXIT.ok;
        }),
      );

    program
      .command("doctor")
      .helpGroup("Setup and diagnostics")
      .description(
        "Check the whole Callsign setup (packages, config, registry, CI, agent instructions, monitoring, framework adapters) and say how to fix each problem",
      )
      .option("--fix", "apply the safe, automatic fixes (generate, baseline --prune), then check again")
      .option("--json", "machine-readable output")
      .addHelpText("after", helpFooter(["callsign doctor", "callsign doctor --fix", "callsign doctor --json"]))
      .action(
        guard("doctor", async (opts: { fix?: boolean; json?: boolean }) => {
          const json = wantsJson(opts);
          const { doctor } = await import("./doctor.js");
          const runner = cliRunner();
          const projects = await listWorkspaceProjects();
          if (projects) {
            const { runInWorkspace } = await import("./workspace-helpers.js");
            const results = await runInWorkspace(projects, async (p) => ({
              dir: p.dir,
              name: p.name,
              ...(await doctor(p.root, VERSION, { fix: opts.fix })),
            }));
            const ok = results.every((r) => r.ok);
            if (json) emit("doctor", ok, { version: VERSION, workspaces: results });
            else
              results.forEach((r, i) => {
                io.out(`${i === 0 ? "" : "\n"}── ${r.dir === "." ? "workspace root" : r.dir}`);
                printDoctor(io, r, runner);
              });
            return ok ? EXIT.ok : EXIT.failed;
          }
          const r = await doctor(root(), VERSION, { fix: opts.fix });
          if (json) emit("doctor", r.ok, r);
          else printDoctor(io, r, runner);
          return r.ok ? EXIT.ok : EXIT.failed;
        }),
      );

    program
      .command("eject")
      .description(
        "Remove Callsign from this project: unwrap identify() calls, remove runtime imports, and clean up setup artifacts",
      )
      .option("--dry-run", "preview every edit, artifact deletion, and manual follow-up without modifying any files")
      .option("--keep-artifacts", "keep callsign.config.json, .callsign/, CI workflow, and agent instructions")
      .option(
        "--remove-comments",
        "also remove callsign:failure and callsign-ignore comments across all catalog languages",
      )
      .option("--json", "machine-readable output")
      .action(
        guard(
          "eject",
          async (opts: { dryRun?: boolean; keepArtifacts?: boolean; removeComments?: boolean; json?: boolean }) => {
            const options = {
              dryRun: opts.dryRun,
              keepArtifacts: opts.keepArtifacts,
              removeComments: opts.removeComments,
            };
            const ws = await workspace();
            if (ws) {
              const { ejectWorkspace } = await import("./eject.js");
              const r = await ejectWorkspace(root(), ws, options);
              if (wantsJson(opts)) emit("eject", r.ok, r);
              else printWorkspaceEject(io, r);
              return r.ok ? EXIT.ok : EXIT.failed;
            }
            const [{ eject }, { loadConfig }] = await Promise.all([import("./eject.js"), import("./config.js")]);
            const r = await eject(loadConfig(root()), options);
            if (wantsJson(opts)) emit("eject", r.ok, r);
            else printEject(io, r);
            return r.ok ? EXIT.ok : EXIT.failed;
          },
        ),
      );

    program
      .command("lsp")
      .description(
        "Start the Language Server Protocol (LSP) server over stdio for editor diagnostics, quick fixes, hover, and definitions",
      )
      .action(
        guard("lsp", async () => {
          const { startLspServer } = await import("./lsp/server.js");
          return startLspServer({
            cwd: root(),
            explicitCwd: program.getOptionValueSource("cwd") === "cli",
            version: VERSION,
          });
        }),
      );

    try {
      await program.parseAsync(argv, { from: "user" });
    } catch (err) {
      if (err instanceof CommanderError) {
        // A usage error (missing argument, unknown option) under --json is still exit 2, with the JSON envelope.
        if (jsonRequested && err.exitCode !== 0 && err.code !== "commander.version") {
          const command = argv.find((a) => program.commands.some((c) => c.name() === a)) ?? "callsign";
          emitJsonError(
            io,
            command,
            { type: "usage", message: err.message.replace(/^error: /, "") },
            {},
            compactRequested,
          );
          return EXIT.error;
        }
        return err.code === "commander.helpDisplayed" || err.code === "commander.version" || err.exitCode === 0
          ? EXIT.ok
          : EXIT.error;
      }
      throw err;
    }
    return exitCode;
  });
}

function printSummary(io: Io, s: ScanSummary, describeThrowSummary: typeof describeThrowSummaryFn): void {
  io.out("");
  io.out(`  ${s.filesAnalyzed} source files analyzed`);
  io.out(`  ${s.errorLocations} supported error locations discovered`);
  io.out(`  ${s.unidentified} errors without identifiers`);
  io.out(`  ${s.identified} existing identifiers preserved`);
  if (s.invalidIdentifiers) io.out(`  ${s.invalidIdentifiers} invalid identifiers`);
  if (s.duplicates) io.out(`  ${s.duplicates} duplicated identifiers`);
  if (s.ambiguous.length) io.out(`  ${s.ambiguous.length} ambiguous locations not transformed (see below)`);
  for (const line of describeThrowSummary(s.throwSummary, { registered: "registered", unregistered: "need a code" }))
    io.out(`  ${line}`);
  for (const p of s.problems) io.out(`  ! ${p.file}: ${p.message}`);
}

function printSetup(
  io: Io,
  r: AnySetupResult,
  describeThrowSummary: typeof describeThrowSummaryFn,
  isWorkspaceSetupResult: (r: AnySetupResult) => r is WorkspaceSetupResult,
): void {
  const mark = { done: "✓", skipped: "-", failed: "✗" } as const;
  if (isWorkspaceSetupResult(r)) {
    io.out(
      `Callsign setup (workspace: ${r.workspaces.length} ${r.workspaces.length === 1 ? "package" : "packages"})\n`,
    );
    for (const s of r.steps) io.out(`  ${mark[s.status]} ${s.message}`);
    if (r.workspaces.length > 0) {
      io.out("\nPackages:");
      for (const w of r.workspaces) {
        const assigned = w.generate
          ? `${w.generate.assigned.length} assigned, ${w.generate.preserved} preserved`
          : "skipped";
        io.out(`  ${w.dir === "." ? "workspace root" : w.dir} (${w.namespace}): ${assigned}`);
      }
    }
    if (r.steps.some((s) => s.id === "generate" && s.status === "failed")) {
      for (const w of r.workspaces) {
        if (!w.generate) continue;
        const failed =
          w.generate.problems.length > 0 ||
          w.generate.duplicates.length > 0 ||
          w.generate.skipped.length > 0 ||
          w.generate.invalid.length > 0 ||
          w.generate.reused.length > 0;
        if (failed) {
          io.out(`\n── ${w.dir === "." ? "workspace root" : w.dir} (${w.namespace})`);
          printGenerate(io, w.generate, describeThrowSummary, r.runner);
        }
      }
      return;
    }
    if (r.check) {
      io.out(
        r.check.ok
          ? `\n✓ ${formatCliCommand(r.runner, "check")} passes (${r.check.summary.projects} projects, ${r.check.summary.identified} error locations identified).`
          : `\n✗ ${formatCliCommand(r.runner, "check")} fails; run \`${formatCliCommand(r.runner, "check")}\` for details.`,
      );
    }
    if (r.nextSteps.length) {
      io.out("\nWhat is left:");
      for (const [i, step] of r.nextSteps.entries()) {
        const prefix = `  ${i + 1}. `;
        const indent = " ".repeat(prefix.length);
        const lines = step.trimEnd().split(/\r?\n/);
        io.out(`${prefix}${lines[0]}`);
        for (const line of lines.slice(1)) io.out(line.length > 0 ? `${indent}${line}` : "");
      }
      io.out(`Run \`${formatCliCommand(r.runner, "doctor")}\` for the full list.`);
    }
    io.out(
      "\nReview the changes with git diff, then commit callsign.config.json, each package's callsign.config.json, .callsign/errors.json and the source changes together.",
    );
    return;
  }
  io.out("Callsign setup\n");
  for (const s of r.steps) io.out(`  ${mark[s.status]} ${s.message}`);
  if (r.generate && r.steps.some((s) => s.id === "generate" && s.status === "failed")) {
    io.out("");
    printGenerate(io, r.generate, describeThrowSummary, r.runner);
    return;
  }
  if (r.check) {
    io.out(
      r.check.ok
        ? `\n✓ ${formatCliCommand(r.runner, "check")} passes (${r.check.summary.identified} error locations identified).`
        : `\n✗ ${formatCliCommand(r.runner, "check")} fails; run \`${formatCliCommand(r.runner, "check")}\` for details.`,
    );
  }
  printAdvice(io, r.init.advice, r.runner);
  if (r.nextSteps.length) {
    io.out("\nWhat is left:");
    for (const [i, step] of r.nextSteps.entries()) {
      const prefix = `  ${i + 1}. `;
      const indent = " ".repeat(prefix.length);
      const lines = step.trimEnd().split(/\r?\n/);
      io.out(`${prefix}${lines[0]}`);
      for (const line of lines.slice(1)) io.out(line.length > 0 ? `${indent}${line}` : "");
    }
    io.out(`Run \`${formatCliCommand(r.runner, "doctor")}\` for the full list.`);
  }
  if (r.generate === null) {
    io.out(
      `\nNo source files were modified. Install the runtime library, then run \`${formatCliCommand(r.runner, "generate")}\` and \`${formatCliCommand(r.runner, "check")}\`.`,
    );
  } else {
    io.out(
      "\nReview the changes with git diff, then commit callsign.config.json, .callsign/errors.json and the source changes together.",
    );
  }
}

function printLanguages(io: Io, languages: LanguageUse[]): void {
  if (languages.length === 0) return;
  io.out("\nLanguages:");
  for (const l of languages) {
    const support = l.support === "native" ? "errors get codes" : "callsign:failure marks";
    io.out(
      `  ${l.included ? "✓" : "-"} ${l.name}: ${l.files} file${l.files === 1 ? "" : "s"}, ${support}${l.included ? "" : ` (not covered: ${l.reason})`}`,
    );
  }
}

function printAdvice(io: Io, a: InitAdvice, runner: string): void {
  if (a.unprovenThrows === 0) return;
  io.out(
    `\n${a.unprovenThrows} unproven throw${a.unprovenThrows === 1 ? "" : "s"}: Callsign cannot tell whether these create an error, so it leaves them alone.`,
  );
  for (const e of a.examples) io.out(`  ${e.file}:${e.line}  ${e.expression}`);
  if (a.unprovenThrows > a.examples.length)
    io.out(
      `  ... and ${a.unprovenThrows - a.examples.length} more (${formatCliJsonCommand(runner, "scan")} lists them all)`,
    );
  if (a.recommended !== a.enforcement) {
    io.out(`\nRecommended enforcement: ${a.recommended}. ${a.reason}`);
    for (const [i, step] of a.nextSteps.entries()) io.out(`  ${i + 1}. ${step}`);
  } else {
    io.out(`\n${a.reason}`);
  }
}

function printFixPreview(io: Io, preview: CheckFixPreview, dir?: string): void {
  const show = <T extends { file: string; line: number; symbol: string | null }>(s: T) =>
    describe(dir === undefined ? s : { ...s, file: fromRoot(dir, s.file) });
  for (const a of preview.assigned) io.out(`  + ${a.code}${a.provisional ? " (provisional)" : ""}  ${show(a)}`);
  for (const c of preview.recoded)
    io.out(
      `  ~ ${c.code}${c.provisional ? " (provisional)" : ""}  ${show(c)} (copy of ${c.from}, would get a new identifier)`,
    );
  for (const c of preview.recodedReused)
    io.out(
      `  ~ ${c.code}${c.provisional ? " (provisional)" : ""}  ${show(c)} (carried retired code ${c.from}, would get a new identifier)`,
    );
}

function printCheckRecommendations(
  io: Io,
  issues: { type: string; fix: { action: string; autoFixable: boolean } }[],
  autoFixable: boolean,
  autoFixActions: AutoFixAction[],
  base: string | undefined,
  here: boolean,
  runner: string,
): void {
  const where = here ? " here" : "";
  const hasSafe = autoFixActions.length > 0;
  const hasUnsafe = issues.some((i) => i.type === "retired-code-reused" || i.type === "duplicate-identifier");
  const baseFlag = base && autoFixActions.includes("restore-registry-history") ? ` --base ${base}` : "";
  const sequence = autoFixActions.map((a) => formatAutoFixCommand(a, runner, base)).join(" && ");
  if (autoFixable) {
    io.out(`\nRun \`${formatCliCommand(runner, `check --fix${baseFlag}`)}\`${where} to fix all of these.`);
    if (sequence) io.out(`Or run: \`${sequence}\``);
  } else if (hasSafe) {
    io.out(`\nRun \`${formatCliCommand(runner, `check --fix${baseFlag}`)}\`${where} to apply the safe fixes.`);
    if (sequence) io.out(`Or run: \`${sequence}\``);
  }
  if (hasUnsafe) {
    io.out(
      `${!autoFixable && !hasSafe ? "\n" : ""}Unsafe fixes available: run \`${formatCliCommand(runner, "check --fix --unsafe --dry-run")}\`${where} to preview replacement identifiers, then \`${formatCliCommand(runner, "check --fix --unsafe")}\`${where} to apply.`,
    );
  }
}

function printCheck(io: Io, r: CheckResult, describeThrowSummary: typeof describeThrowSummaryFn, runner: string): void {
  if (r.scope.mode === "full" && r.scope.fallbackReason) {
    io.err(`Callsign: checking the whole project because ${r.scope.fallbackReason}.`);
  }
  if (r.dryRun) {
    io.out("Dry run: no files were changed.\n");
    for (const f of r.appliedFixes ?? []) io.out(`  Would fix: ${f.summary} (${f.command})`);
    if (r.preview) printFixPreview(io, r.preview);
    if (r.provisionalNotice) io.out(`\n${r.provisionalNotice}`);
    if ((r.appliedFixes?.length ?? 0) > 0 || r.provisionalNotice) io.out("");
  } else if ((r.appliedFixes?.length ?? 0) > 0) {
    for (const f of r.appliedFixes!) io.out(`  Fixed: ${f.summary} (${f.command})`);
    io.out("");
  }
  const scopeNote =
    r.scope.mode === "changed"
      ? ` (${r.scope.changedFiles.length} changed files since ${r.scope.base}${
          r.scope.hiddenIssues ? `; ${r.scope.hiddenIssues} issues in unchanged files not shown` : ""
        })`
      : r.scope.mode === "staged"
        ? ` (${r.scope.stagedFiles.length} staged ${r.scope.stagedFiles.length === 1 ? "file" : "files"}${
            r.scope.hiddenIssues ? `; ${r.scope.hiddenIssues} issues in unstaged files not shown` : ""
          })`
        : r.scope.mode === "paths"
          ? ` (${r.scope.paths.length} targeted ${r.scope.paths.length === 1 ? "path" : "paths"}${
              r.scope.hiddenIssues ? `; ${r.scope.hiddenIssues} issues outside targeted paths not shown` : ""
            })`
          : "";
  if (r.ok) {
    io.out(
      `Callsign check passed${scopeNote}. ${r.summary.identified} identified error locations in ${r.summary.filesAnalyzed} files.`,
    );
    for (const line of describeThrowSummary(r.summary.throws)) io.out(line);
    if (r.enforcement === "default" && r.summary.ambiguous) {
      io.out(
        `${r.summary.ambiguous} ambiguous locations were not checked (see \`${formatCliCommand(runner, "scan")}\`; use --strict or --baseline to fail on them).`,
      );
    }
    if (r.baseline?.covered)
      io.out(`${r.baseline.covered} ambiguous locations allowed by the baseline (${r.baseline.file}).`);
    if (r.integrity?.compared)
      io.out(
        `Registry history compared with ${r.integrity.base} (${r.integrity.commit?.slice(0, 12)}): nothing lost or rewritten.`,
      );
    return;
  }
  io.out(`Callsign check failed${scopeNote}.\n`);
  for (const i of r.issues) {
    io.out(i.file ? `${i.line ? `${i.file}:${i.line}` : i.file}\n  ${i.message}` : `  ${i.message}`);
    io.out(`  Fix: ${i.fix.instructions}`);
  }
  printCheckRecommendations(io, r.issues, r.autoFixable, r.autoFixActions, r.integrity?.base, false, runner);
}

/**
 * The project of a workspace that a code belongs to: the one whose namespace starts it. When several
 * projects share the namespace, the first whose registry has the code (else the first of them).
 */
async function ownerOf(projects: LoadedProject[], code: string): Promise<LoadedProject | undefined> {
  const sharing = projects.filter((p) => code.startsWith(`${p.loaded.config.namespace}-`));
  if (sharing.length < 2) return sharing[0];
  const { loadRegistry, registryPath } = await import("./registry.js");
  return (
    sharing.find(
      (p) => loadRegistry(registryPath(p.loaded.root, p.loaded.config.registry))?.errors[code] !== undefined,
    ) ?? sharing[0]
  );
}

function printWorkspaceCheck(
  io: Io,
  r: WorkspaceCheckResult,
  describeThrowSummary: typeof describeThrowSummaryFn,
  runner: string,
): void {
  for (const w of r.workspaces) {
    if (w.scope.mode === "full" && w.scope.fallbackReason) {
      io.err(`Callsign: checking all of ${w.dir} because ${w.scope.fallbackReason}.`);
    }
  }
  if (r.dryRun) {
    io.out("Dry run: no files were changed.\n");
    for (const f of r.appliedFixes ?? []) io.out(`  Would fix (${f.workspace ?? "."}): ${f.summary} (${f.command})`);
    for (const w of r.workspaces) if (w.preview) printFixPreview(io, w.preview, w.dir);
    if (r.provisionalNotice) io.out(`\n${r.provisionalNotice}`);
    if ((r.appliedFixes?.length ?? 0) > 0 || r.provisionalNotice) io.out("");
  } else if ((r.appliedFixes?.length ?? 0) > 0) {
    for (const f of r.appliedFixes!) io.out(`  Fixed (${f.workspace ?? "."}): ${f.summary} (${f.command})`);
    io.out("");
  }
  const changed = r.workspaces.flatMap((w) => (w.scope.mode === "changed" ? [w.scope] : []));
  const staged = r.workspaces.flatMap((w) => (w.scope.mode === "staged" ? [w.scope] : []));
  const targeted = r.workspaces.flatMap((w) => (w.scope.mode === "paths" ? [w.scope] : []));
  const scopeNote = changed.length
    ? (() => {
        const hidden = changed.reduce((n, s) => n + s.hiddenIssues, 0);
        return ` (${changed.reduce((n, s) => n + s.changedFiles.length, 0)} changed files since ${changed[0]!.base}${hidden ? `; ${hidden} issues in unchanged files not shown` : ""})`;
      })()
    : staged.length
      ? (() => {
          const count = staged.reduce((n, s) => n + s.stagedFiles.length, 0);
          const hidden = staged.reduce((n, s) => n + s.hiddenIssues, 0);
          return ` (${count} staged ${count === 1 ? "file" : "files"}${hidden ? `; ${hidden} issues in unstaged files not shown` : ""})`;
        })()
      : targeted.length
        ? (() => {
            const count = targeted.reduce((n, s) => n + s.paths.length, 0);
            const hidden = targeted.reduce((n, s) => n + s.hiddenIssues, 0);
            return ` (${count} targeted ${count === 1 ? "path" : "paths"}${hidden ? `; ${hidden} issues outside targeted paths not shown` : ""})`;
          })()
        : "";
  const projects = `${r.summary.projects} projects`;
  if (r.ok) {
    io.out(
      `Callsign check passed (${projects})${scopeNote}. ${r.summary.identified} identified error locations in ${r.summary.filesAnalyzed} files.`,
    );
    for (const w of r.workspaces)
      io.out(`  ${w.dir === "." ? "workspace root" : w.dir} (${w.namespace}): ${w.summary.identified} identified`);
    for (const line of describeThrowSummary(r.summary.throws)) io.out(line);
    const defaultAmbiguous = r.workspaces
      .filter((w) => w.enforcement === "default")
      .reduce((n, w) => n + w.summary.ambiguous, 0);
    if (defaultAmbiguous) {
      io.out(
        `${defaultAmbiguous} ambiguous locations were not checked (see \`${formatCliCommand(runner, "scan")}\`; use --strict or --baseline to fail on them).`,
      );
    }
    const baselined = r.workspaces.filter((w) => w.baseline?.covered);
    if (baselined.length === 1) {
      const w = baselined[0]!;
      io.out(
        `${w.baseline!.covered} ambiguous locations allowed by the baseline (${fromRoot(w.dir, w.baseline!.file)}).`,
      );
    } else if (baselined.length > 1) {
      const covered = baselined.reduce((n, w) => n + w.baseline!.covered, 0);
      io.out(
        `${covered} ambiguous locations allowed by baselines (${baselined.map((w) => fromRoot(w.dir, w.baseline!.file)).join(", ")}).`,
      );
    }
    const compared = r.workspaces.flatMap((w) => (w.integrity?.compared ? [w.integrity] : []));
    if (compared.length)
      io.out(
        `Registry history compared with ${compared[0]!.base} (${compared[0]!.commit?.slice(0, 12)}) in ${compared.length} of ${projects}: nothing lost or rewritten.`,
      );
    return;
  }
  io.out(`Callsign check failed (${projects})${scopeNote}.\n`);
  for (const i of r.issues) {
    io.out(i.file ? `${i.line ? `${i.file}:${i.line}` : i.file}\n  ${i.message}` : `  ${i.workspace}: ${i.message}`);
    io.out(`  Fix: ${i.fix.instructions}`);
  }
  const base = r.workspaces.find((w) => w.integrity?.base)?.integrity?.base;
  printCheckRecommendations(io, r.issues, r.autoFixable, r.autoFixActions, base, true, runner);
}

const DOCTOR_MARK: Record<DoctorCheck["status"], string> = { pass: "✓", warn: "!", fail: "✗", skip: "-" };

function printDoctor(io: Io, r: DoctorResult, runner: string): void {
  io.out(`Callsign doctor (${r.version})\n`);
  for (const f of r.fixed) io.out(`  Fixed: ${f.summary} (${f.command})`);
  if (r.fixed.length) io.out("");
  for (const c of r.checks) {
    io.out(`  ${DOCTOR_MARK[c.status]} ${c.message}`);
    for (const d of c.details) io.out(`      ${d}`);
    if (c.fix && (c.status === "warn" || c.status === "fail")) {
      io.out(`      Fix: ${c.fix.instructions.replace(/\n/g, "\n      ")}`);
      if (c.fix.docs) io.out(`      More: ${c.fix.docs}`);
    }
  }
  const { passed, warnings, failed } = r.summary;
  const parts = [`${passed} checks passed`, `${warnings} warnings`];
  if (failed) parts.push(`${failed} failed`);
  io.out(`\n${parts.join(" · ")}`);
  if (r.checks.some((c) => c.fix?.autoFixable && c.status !== "pass"))
    io.out(`Run \`${formatCliCommand(runner, "doctor --fix")}\` to apply the automatic fixes.`);
}

function printRecover(io: Io, r: RecoverResult, runner: string): void {
  if (r.problems.length > 0) {
    io.out("Callsign did not change anything because some files could not be analyzed:");
    for (const p of r.problems) io.out(`  ${p.file}: ${p.message}`);
    io.out(
      `Fix the syntax errors, or add non-source files to \`exclude\` in callsign.config.json, then run \`${formatCliCommand(runner, "recover")}\` again.`,
    );
    return;
  }
  if (r.failures.length > 0) {
    io.out("Callsign did not change the registry because explicit recovery sources failed:");
    for (const f of r.failures) io.out(`  ${f.source}: ${f.reason}`);
    return;
  }
  if (r.dryRun) io.out("Dry run: no files were changed.\n");
  for (const s of r.sources) io.out(`  read ${s.codes} codes from ${s.kind === "history" ? "commit " : ""}${s.ref}`);
  for (const s of r.skipped) io.out(`  skipped ${s.source}: ${s.reason}`);
  for (const c of r.recovered) io.out(`  + ${c.code}  ${c.status}  (from ${c.from})`);
  io.out(
    `${r.recovered.length} codes ${r.dryRun ? "would be recovered" : "recovered"}; the registry has ${r.registry.total} codes`,
  );
  io.out(
    r.registry.changed
      ? `Registry ${r.dryRun ? "would be written" : "written"} (${r.registry.path}). Review it with git diff, then commit.`
      : `Registry already complete (${r.registry.path}).`,
  );
  for (const step of r.nextSteps) io.out(`  Next: ${step}`);
}

function printBaseline(io: Io, r: BaselineResult): void {
  const entry = (e: BaselineEntry) => `  ${e.file}${e.symbol ? ` (${e.symbol})` : ""}: ${e.expression}`;
  if (r.dryRun) io.out("Dry run: no files were changed.\n");
  if (r.added.length) io.out(`Added ${r.added.length} locations:\n${r.added.map(entry).join("\n")}`);
  if (r.removed.length)
    io.out(`Removed ${r.removed.length} locations that are gone:\n${r.removed.map(entry).join("\n")}`);
  io.out(
    r.changed
      ? `${r.dryRun ? "Would write" : "Wrote"} ${r.file} (${r.entries} locations). Commit it.`
      : `${r.file} is up to date (${r.entries} locations).`,
  );
}

function printInspect(io: Io, r: InspectResult, runner: string): void {
  io.out(`Error: ${r.code}\n`);
  io.out(`Status:   ${r.status}`);
  io.out(`File:     ${loc(r.source)}`);
  io.out(`Function: ${r.source.symbol ?? "(unknown)"}`);
  io.out(`Type:     ${r.kind ?? "(unknown)"}`);
  if (r.message !== null) io.out(`Message:  ${r.message}`);
  else if (r.messagePattern !== null)
    io.out(`Message:  ${r.messagePattern}  (template: each ${"${…}"} varies at run time)`);
  if (r.status === "active" && !r.sourceVerified) {
    io.out(`\nWarning: registered as active but not found in source. Run \`${formatCliCommand(runner, "check")}\`.`);
  }
}

function printGenerate(
  io: Io,
  r: GenerateResult,
  describeThrowSummary: typeof describeThrowSummaryFn,
  runner: string,
): void {
  if (r.problems.length > 0) {
    io.out("Callsign did not change anything because some files could not be analyzed:");
    for (const p of r.problems) io.out(`  ${p.file}: ${p.message}`);
    io.out(
      `Fix the syntax errors, or add non-source files to \`exclude\` in callsign.config.json, then run \`${formatCliCommand(runner, "generate")}\` again.`,
    );
    return;
  }
  if (r.dryRun) io.out("Dry run: no files were changed.\n");
  for (const a of r.assigned) io.out(`  + ${a.code}${a.provisional ? " (provisional)" : ""}  ${describe(a)}`);
  io.out(`${r.assigned.length} error identifiers ${r.dryRun ? "would be generated" : "generated"}`);
  io.out(`${r.preserved} existing identifiers preserved`);
  for (const line of describeThrowSummary(r.throwSummary, {
    registered: "already had a code",
    unregistered: r.dryRun ? "would get one" : "got one",
  }))
    io.out(line);
  if (r.recoded.length)
    io.out(`${r.recoded.length} duplicated copies ${r.dryRun ? "would get" : "given"} new identifiers`);
  const retired = r.registry.changes.filter((c) => c.change === "retired").length;
  if (retired) io.out(`${retired} identifiers ${r.dryRun ? "would be retired" : "retired"}`);
  if (r.registry.resolvedConflict) {
    io.out(
      `Merge conflict in ${r.registry.path} ${r.dryRun ? "would be resolved" : "resolved"} (kept the codes from both sides)`,
    );
  }
  io.out(
    r.registry.changed
      ? `Error registry ${r.dryRun ? "would be updated" : "updated"} (${r.registry.path})`
      : "Error registry already up to date",
  );
  if (r.provisionalNotice) io.out(`\n${r.provisionalNotice}`);
  for (const s of r.skipped) io.out(`Skipped ${s.file}:${s.line}: ${s.reason}`);
  printAmbiguous(io, r.ambiguous);
  for (const s of r.invalid) io.out(`Invalid identifier ${s.code} at ${describe(s)}: fix by hand`);
  for (const c of r.recodedReused) {
    io.out(
      `  ~ ${c.code}${c.provisional ? " (provisional)" : ""}  ${describe(c)} (carried the retired code ${c.from}, ${r.dryRun ? "would get" : "given"} a new identifier)`,
    );
  }
  for (const s of r.reused) {
    io.out(
      s.reason
        ? `Retired code ${s.code} is used at ${describe(s)} for a different error. Could not rewrite it: ${s.reason}. Fix this site by hand, then run \`${formatCliCommand(runner, "generate")}\`.`
        : `Retired code ${s.code} is used at ${describe(s)} for a different error. Run \`${formatCliCommand(runner, "generate --fix-reused")}\` to give it a new identifier.`,
    );
  }
  for (const c of r.recoded) {
    io.out(
      `  ~ ${c.code}${c.provisional ? " (provisional)" : ""}  ${describe(c)} (copy of ${c.from}, ${r.dryRun ? "would get" : "given"} a new identifier)`,
    );
  }
  printDuplicates(io, r, runner);
  if (r.duplicates.length === 0 && r.skipped.length === 0 && r.invalid.length === 0 && r.reused.length === 0)
    io.out("No duplicate identifiers detected");
}

function printDuplicates(io: Io, r: GenerateResult, runner: string): void {
  for (const d of r.duplicates) {
    io.out(`Duplicate identifier ${d.code}:`);
    for (const s of d.sites) {
      const o = d.original;
      const role = o && s.file === o.file && s.line === o.line && s.column === o.column ? "original" : "copy";
      io.out(`  ${describe(s)}${d.original ? `  [${role}]` : ""}`);
    }
    io.out(`  ${d.reason}`);
    if (d.fixable) {
      io.out(`  Run \`${formatCliCommand(runner, "generate --fix-duplicates")}\` to give the copies new identifiers.`);
    } else {
      const hasFailureSite = d.sites.some((s) => s.type === "failure-site");
      const hasWrapper = d.sites.some((s) => s.type !== "failure-site");
      const action =
        hasFailureSite && hasWrapper
          ? "remove the identify() wrapper or the code in the `callsign:failure` comment from each copy"
          : hasFailureSite
            ? "remove the code from the `callsign:failure` comment on each copy"
            : "remove the identify() wrapper from each copy";
      io.out(
        `  Fix by hand: ${action} (check \`git log\` to find the newer one), then run \`${formatCliCommand(runner, "generate")}\`.`,
      );
    }
  }
}

function printSkipped(io: Io, s: ScanSummary, notableSkips: typeof notableSkipsFn): void {
  const skips = notableSkips(s.throws);
  if (skips.length === 0) return;
  io.out(`\nSkipped on purpose (not new errors, so no code; rethrows are not listed):`);
  for (const t of skips) io.out(`  ${t.file}:${t.line}:${t.column}  throw ${t.expression}\n      ${t.reason}`);
}

function printFailures(
  io: Io,
  report: FailureReport,
  showExpected: boolean,
  showSecondary: boolean,
  dir?: string,
): void {
  const { summary } = report;
  io.out(`\nFailure candidates (report only; nothing was changed and check is unaffected):`);
  io.out(
    `  ${summary.failureCandidates - summary.secondaryCandidates} candidates${summary.secondaryCandidates > 0 ? ` (+${summary.secondaryCandidates} lower priority)` : ""}, ${summary.expectedOutcomes} expected outcomes, ${summary.handledCatches} of ${summary.catchBlocks} catch blocks handle the failure`,
  );
  const show = (s: FailureReport["sites"][number]) => {
    const file = dir === undefined ? s.file : fromRoot(dir, s.file);
    io.out(
      `  ${file}:${s.line}:${s.column}  ${s.pattern}${s.pattern === "failed-http-request" ? " (experimental)" : ""} / ${s.handling}  [${s.confidence}]${s.symbol ? `  in ${s.symbol}` : ""}`,
    );
    for (const r of s.reasons) io.out(`      ${r}`);
    if (s.evidence.length > 0) io.out(`      evidence: ${s.evidence.join(", ")}`);
  };
  for (const s of report.sites) if (s.classification === "failure-candidate" && s.priority === "primary") show(s);
  if (showSecondary) {
    io.out(`\nLower priority (surfaced or rethrown, not swallowed):`);
    for (const s of report.sites) if (s.classification === "failure-candidate" && s.priority === "secondary") show(s);
  } else if (summary.secondaryCandidates > 0)
    io.out(`  (${summary.secondaryCandidates} lower-priority candidates not listed; add --secondary to see them)`);
  if (showExpected) {
    io.out(`\nExpected outcomes (no code needed):`);
    for (const s of report.sites) if (s.classification === "expected-outcome") show(s);
  } else if (summary.expectedOutcomes > 0)
    io.out(`  (${summary.expectedOutcomes} expected outcomes not listed; add --expected to see them)`);
  if (summary.failureCandidates - summary.secondaryCandidates > 0) {
    const cmd = dir && dir !== "." ? `callsign --cwd ${dir} annotate --plan` : "callsign annotate --plan";
    io.out(`\nNext: run \`${cmd}\` to create a review plan for these candidates.`);
  }
}

function printAmbiguous(io: Io, ambiguous: AmbiguousSite[]): void {
  if (ambiguous.length === 0) return;
  io.out(
    `\nAmbiguous (not transformed; make provable, add // callsign-track and run generate, or add // callsign-ignore):`,
  );
  for (const a of ambiguous) io.out(`  ${a.file}:${a.line}:${a.column}  ${a.expression}\n      ${a.reason}`);
}

function printExposure(io: Io, r: ExposureReport): void {
  const n = r.summary;
  io.out(
    `Failure annotations: ${n.failureAnnotations} (scope: failure annotations only, not every Callsign-managed error)`,
  );
  const printBoundaries = (): void => {
    if (r.boundaries.length === 0) return;
    io.out(
      `\nNext.js error pages: ${r.boundaries.length} (does the page read a Callsign code? Reading is not showing: visibility stays unverified)`,
    );
    for (const b of r.boundaries)
      io.out(
        `  ${b.severity === "ok" ? "OK  " : "NOTE"}  ${b.file}  ${b.status === "reads-code" ? "reads a code" : b.status === "unclear" ? "unclear" : "does not read a code"}${b.severity === "ok" ? "" : `\n      ${b.reason}`}`,
      );
  };
  if (n.failureAnnotations === 0) {
    if (r.problems.length === 0) {
      io.out(
        "Nothing to check. Mark a failure with `// callsign:failure[user-facing] <label>` to track it, or run `callsign scan --failures` followed by `callsign annotate --plan` to review candidates.",
      );
    }
    printBoundaries();
    if (r.problems.length > 0) io.err("\nThis report is incomplete: some files could not be read or parsed.");
    for (const p of r.problems) io.err(`  ${p.file}: ${p.message}`);
    return;
  }
  io.out(
    `  code written in its function: ${n.byStatus.referenced}   not found there: ${n.byStatus["not-referenced"]}   unclear: ${n.byStatus.ambiguous}   stale: ${n.byStatus["stale-reference"]}   no code yet: ${n.byStatus.unassigned}`,
  );
  io.out(
    "This checks the source only. Callsign cannot prove that a person sees a code: visibility is unverified for every entry.",
  );
  for (const f of r.findings) {
    if (f.severity === "ok") continue;
    io.out(
      `\n  ${f.severity.toUpperCase()}  ${f.file}:${f.line}${f.symbol ? ` (${f.symbol})` : ""}  ${f.code ?? "(no code)"}  [${f.intent}]`,
    );
    io.out(`      ${f.reason}`);
    for (const ref of f.references.filter((x) => x.kind !== "own"))
      io.out(`      mentions ${ref.code} (${ref.kind.replace("-", " ")}) on line ${ref.line}`);
  }
  printBoundaries();
  for (const d of r.diagnostics) io.out(`\n  NOTE  ${d.file}:${d.line}  ${d.message}`);
  if (r.problems.length > 0) io.err("\nThis report is incomplete: some files could not be read or parsed.");
  for (const p of r.problems) io.err(`  ${p.file}: ${p.message}`);
}

const EVENT_SOURCE_LABEL: Record<EventSource, string> = {
  sentry: "Sentry event",
  "problem-details": "Problem details",
  opentelemetry: "OpenTelemetry span",
  posthog: "PostHog event",
  pino: "Pino log",
  unknown: "Event",
};

function printContext(io: Io, r: ContextResult, runner: string): void {
  printInspect(io, r.inspect, runner);
  if (r.type === "failure-site") io.out("Kind:     explicit failure mark");
  if (r.event) {
    const e = r.event;
    const label = EVENT_SOURCE_LABEL[e.source];
    if (e.source === "sentry") {
      io.out(
        `\n${label}${e.eventId ? ` ${e.eventId}` : ""}: release ${e.release ?? "(none)"}, environment ${e.environment ?? "(none)"}`,
      );
    } else {
      const meta: string[] = [];
      if (e.release) meta.push(`release ${e.release}`);
      if (e.environment) meta.push(`environment ${e.environment}`);
      if (e.level) meta.push(`level ${e.level}`);
      io.out(`\n${label}${e.eventId ? ` ${e.eventId}` : ""}${meta.length > 0 ? `: ${meta.join(", ")}` : ""}`);
    }
    if (e.exception) io.out(`  ${e.exception.type ?? "Error"}: ${e.exception.value ?? ""}`);
    for (const f of e.frames)
      io.out(
        `  at ${f.function ?? "(anonymous)"} (${f.file ?? "?"}${f.line === null ? "" : `:${f.line}`})${f.inApp === false ? " [library]" : ""}`,
      );
  }
  if (r.release.status === "matched" && r.release.released && r.release.manifest) {
    io.out(`\nIn release ${r.release.manifest.release}: ${r.release.released.file}:${r.release.released.line}`);
    if (r.release.manifest.commit)
      io.out(`  Source: git show ${r.release.manifest.commit.slice(0, 12)}:${r.release.released.file}`);
  }
  if (r.excerpt) {
    io.out(`\nSource now (${r.excerpt.file}):`);
    for (const l of r.excerpt.lines)
      io.out(`${l.line === r.inspect.source.line ? ">" : " "} ${String(l.line).padStart(4)}  ${l.text}`);
  }
  if (r.history.length > 0) {
    io.out("\nRecent commits touching the file:");
    for (const h of r.history) io.out(`  ${h.commit}  ${h.date.slice(0, 10)}  ${h.subject}`);
  }
  for (const n of r.notes) io.out(`\nNote: ${n}`);
}

function printReleaseInspect(io: Io, r: ReleaseInspectResult, runner: string): void {
  const was = r.released;
  io.out(`Error: ${r.code}\n`);
  io.out(`In release ${r.manifest.release}${r.manifest.commit ? ` (commit ${r.manifest.commit.slice(0, 12)})` : ""}:`);
  io.out(`  File:     ${was.file}:${was.line}`);
  io.out(`  Function: ${was.symbol ?? "(unknown)"}`);
  io.out(`  Type:     ${was.kind ?? "(unknown)"}`);
  if (was.message !== null) io.out(`  Message:  ${was.message}`);
  if (r.manifest.commit) io.out(`  Source:   git show ${r.manifest.commit.slice(0, 12)}:${was.file}`);
  io.out("\nNow:");
  const now = r.current;
  if (!now) io.out("  Not in the current registry.");
  else if (now.status === "retired") io.out("  Retired: this error no longer exists in the current source.");
  else if (!now.sourceVerified)
    io.out(`  Registered as active but not found in source. Run \`${formatCliCommand(runner, "check")}\`.`);
  else {
    const same = now.source.file === was.file && now.source.line === was.line;
    io.out(`  File:     ${loc(now.source)}${same ? " (unchanged)" : ""}`);
    io.out(`  Function: ${now.source.symbol ?? "(unknown)"}`);
  }
}

function printEject(io: Io, r: EjectResult): void {
  if (r.problems.length > 0) {
    io.out("Callsign did not change anything because some files could not be analyzed:");
    for (const p of r.problems) io.out(`  ${p.file}: ${p.message}`);
    return;
  }
  if (r.dryRun) io.out("Dry run: no files were changed.\n");
  const verb = r.dryRun ? "Would update" : "Updated";
  for (const e of r.edits) {
    const parts: string[] = [];
    if (e.unwrapped) parts.push(`${e.unwrapped} unwrapped`);
    if (e.importsRemoved) parts.push(`${e.importsRemoved} import${e.importsRemoved === 1 ? "" : "s"} removed`);
    if (e.importsPruned) parts.push(`${e.importsPruned} import${e.importsPruned === 1 ? "" : "s"} pruned`);
    if (e.commentsRemoved) parts.push(`${e.commentsRemoved} comment${e.commentsRemoved === 1 ? "" : "s"} removed`);
    if (e.codesStripped) parts.push(`${e.codesStripped} code${e.codesStripped === 1 ? "" : "s"} stripped`);
    io.out(`  ${verb} ${e.file} (${parts.join(", ")})`);
  }
  for (const a of r.artifacts) {
    const action =
      a.action === "removed" ? (r.dryRun ? "Would remove" : "Removed") : r.dryRun ? "Would update" : "Updated";
    io.out(`  ${action} ${a.path}`);
  }
  for (const s of r.skipped) io.out(`  Skipped ${s.file}: ${s.reason}`);
  io.out(
    `${r.filesChanged.length} file${r.filesChanged.length === 1 ? "" : "s"} ${r.dryRun ? "would be updated" : "updated"}, ` +
      `${r.unwrapped} identify() call${r.unwrapped === 1 ? "" : "s"} ${r.dryRun ? "would be unwrapped" : "unwrapped"}, ` +
      `${r.importsRemoved} import${r.importsRemoved === 1 ? "" : "s"} ${r.dryRun ? "would be removed" : "removed"}` +
      (r.importsPruned ? `, ${r.importsPruned} pruned` : ""),
  );
  if (r.manualFollowUps.length > 0) {
    io.out("\nManual follow-ups:");
    for (const f of r.manualFollowUps) io.out(`  - ${f.message}`);
  }
  if (r.uninstallCommands.length > 0) {
    io.out("\nUninstall Callsign packages when ready:");
    for (const cmd of r.uninstallCommands) io.out(`  ${cmd}`);
  }
}

function printWorkspaceEject(io: Io, r: WorkspaceEjectResult): void {
  if (r.dryRun) io.out("Dry run: no files were changed.\n");
  for (const [i, w] of r.workspaces.entries()) {
    io.out(`${i === 0 ? "" : "\n"}── ${w.dir === "." ? "workspace root" : w.dir} (${w.namespace})`);
    if (w.problems.length > 0) {
      io.out("  Did not change anything because some files could not be analyzed:");
      for (const p of w.problems) io.out(`    ${p.file}: ${p.message}`);
      continue;
    }
    const verb = r.dryRun ? "Would update" : "Updated";
    for (const e of w.edits) {
      io.out(`  ${verb} ${fromRoot(w.dir, e.file)} (${e.unwrapped} unwrapped)`);
    }
    for (const a of w.artifacts) {
      const action =
        a.action === "removed" ? (r.dryRun ? "Would remove" : "Removed") : r.dryRun ? "Would update" : "Updated";
      io.out(`  ${action} ${fromRoot(w.dir, a.path)}`);
    }
    for (const s of w.skipped) io.out(`  Skipped ${fromRoot(w.dir, s.file)}: ${s.reason}`);
  }
  if (r.rootArtifacts.length > 0) {
    io.out("\n── workspace root artifacts");
    for (const a of r.rootArtifacts) {
      const action =
        a.action === "removed" ? (r.dryRun ? "Would remove" : "Removed") : r.dryRun ? "Would update" : "Updated";
      io.out(`  ${action} ${a.path}`);
    }
  }
  io.out(
    `\n${r.summary.projects} project${r.summary.projects === 1 ? "" : "s"}: ` +
      `${r.summary.filesChanged} file${r.summary.filesChanged === 1 ? "" : "s"} ${r.dryRun ? "would be updated" : "updated"}, ` +
      `${r.summary.unwrapped} identify() call${r.summary.unwrapped === 1 ? "" : "s"} ${r.dryRun ? "would be unwrapped" : "unwrapped"}, ` +
      `${r.summary.artifactsRemoved} artifact${r.summary.artifactsRemoved === 1 ? "" : "s"} ${r.dryRun ? "would be removed" : "removed"}`,
  );
  if (r.manualFollowUps.length > 0) {
    io.out("\nManual follow-ups:");
    for (const f of r.manualFollowUps) io.out(`  - ${f.message}`);
  }
  if (r.uninstallCommands.length > 0) {
    io.out("\nUninstall Callsign packages when ready:");
    for (const cmd of r.uninstallCommands) io.out(`  ${cmd}`);
  }
}
