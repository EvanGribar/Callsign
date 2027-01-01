import { exposureReport, type ExposureReport } from "./exposure.js";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { updateBaseline } from "./baseline.js";
import { checkProject, type CheckProjectResult, type CheckResult } from "./check.js";
import {
  CLI_PACKAGE,
  CONFIG_FILE,
  ConfigError,
  LEGACY_CLI_PACKAGE,
  LEGACY_RUNTIME_MODULE,
  RUNTIME_MODULE,
  loadConfig,
  type LoadedConfig,
} from "./config.js";
import { docsUrl, REPO_URL } from "./constants.js";
import { isDirectory, readTextFile } from "./ci-coverage.js";
import { generateFromScan } from "./generate.js";
import { DOCTOR_AUTO_FIX_ORDER, formatAutoFixCommand } from "./hints.js";
import { languageById } from "./languages/catalog.js";
import {
  checkAgents,
  checkCi,
  type DoctorCheck,
  type DoctorCheckId,
  type DoctorFix,
  type DoctorStatus,
} from "./repo-checks.js";
import { detectCliRunner, formatCliCommand, formatCliJsonCommand, readPackageJson, suggestNamespace, suggestProjectName, upToRepoRoot, type PackageJson } from "./runner.js";
import { codeOnly, importsModule, usesName } from "./wiring.js";
import type { ScanResult } from "./scan-types.js";
import { toPosix } from "./util.js";
import { findWorkspace, listProjects, withWorkspaceCache, type Workspace } from "./workspaces.js";

export {
  checkCi,
  readPackageJson,
  type DoctorCheck,
  type DoctorCheckId,
  type DoctorFix,
  type DoctorStatus,
  type PackageJson,
};

/**
 * `callsign doctor`: a health report on a project's whole Callsign setup, so an
 * agent can tell what is missing and how to fix it without reading the docs.
 *
 * Each check has a stable `id`, a `status` and, when it is not passing, a `fix`
 * shaped like `check`'s fix hints. Only fixes with `autoFixable: true` are
 * applied by `doctor --fix`, and those are exactly the existing safe commands
 * (`generate` and `baseline --prune`). Everything else (installing packages,
 * editing CI or agent instructions, choosing a namespace) is left to a person
 * or agent, with instructions.
 */

export interface DoctorResult {
  /** False when any check failed. Warnings do not make it false. */
  ok: boolean;
  /** Version of the CLI that ran. */
  version: string;
  checks: DoctorCheck[];
  summary: { passed: number; warnings: number; failed: number; skipped: number };
  /** `--fix` only: the fixes that were applied, before the checks above were run again. */
  fixed: { id: DoctorCheckId; action: DoctorFix["action"]; command: string; summary: string }[];
}

/** The release that carries the packages `version` is running from. */
function releaseUrl(version: string): string {
  return `${REPO_URL}/releases/tag/v${version}`;
}

/** Monitoring SDKs and the `@callsign-dev/runtime/observability` helper that goes with each. */
const MONITORING = [
  { name: "Sentry", match: (d: string) => d.startsWith("@sentry/"), helper: "sentryIntegration", where: "in Sentry.init({ integrations })" },
  { name: "OpenTelemetry", match: (d: string) => d.startsWith("@opentelemetry/"), helper: "recordSpanError", where: "where spans record errors" },
  { name: "Pino", match: (d: string) => d === "pino", helper: "pinoLogFormatter", where: "as Pino's formatters.log" },
  { name: "PostHog", match: (d: string) => d === "posthog-node" || d === "posthog-js", helper: "errorAttributes", where: "as captureException properties" },
] as const;

/** Web frameworks and the `@callsign-dev/runtime` adapter that puts the code in their error responses. */
const FRAMEWORKS = [
  { name: "Next.js", dep: "next", module: "next", helpers: ["withCallsign", "createOnRequestError"], where: "wrap route handlers with withCallsign()" },
  { name: "Express", dep: "express", module: "express", helpers: ["callsignErrorHandler"], where: "add app.use(callsignErrorHandler()) after the routes" },
  { name: "Hono", dep: "hono", module: "hono", helpers: ["callsignErrorHandler"], where: "add app.onError(callsignErrorHandler())" },
  { name: "Fastify", dep: "fastify", module: "fastify", helpers: ["callsignErrorHandler"], where: "add fastify.setErrorHandler(callsignErrorHandler())" },
] as const;

export async function doctor(
  root: string,
  version: string,
  options: { fix?: boolean; checked?: CheckProjectResult } = {},
): Promise<DoctorResult> {
  return withWorkspaceCache(async () => {
    const fixed: DoctorResult["fixed"] = [];
    if (options.fix) {
      const first = await diagnose(root, version, options.checked);
      fixed.push(...(await applyFixes(first.loaded, first.checkResult, first.runner, first.scan)));
      if (fixed.length === 0) return result(first.checks, version, fixed);
    }
    const { checks } = await diagnose(root, version, options.fix ? undefined : options.checked);
    return result(checks, version, fixed);
  });
}

function result(checks: DoctorCheck[], version: string, fixed: DoctorResult["fixed"]): DoctorResult {
  const count = (s: DoctorStatus) => checks.filter((c) => c.status === s).length;
  const summary = { passed: count("pass"), warnings: count("warn"), failed: count("fail"), skipped: count("skip") };
  return { ok: summary.failed === 0, version, checks, summary, fixed };
}

async function applyFixes(
  loaded: LoadedConfig | null,
  checkResult: CheckResult | null,
  runner: string,
  scan?: ScanResult,
): Promise<DoctorResult["fixed"]> {
  const fixed: DoctorResult["fixed"] = [];
  if (!loaded || !checkResult || !checkResult.autoFixable) return fixed;
  const actions = new Set(checkResult.issues.filter((i) => i.fix.autoFixable).map((i) => i.fix.action));
  for (const action of DOCTOR_AUTO_FIX_ORDER) {
    if (!actions.has(action)) continue;
    if (action === "generate") {
      const r = await generateFromScan(loaded, {}, scan);
      // generate changes nothing when some files cannot be parsed.
      if (r.problems.length === 0) {
        fixed.push({
          id: "check",
          action: "generate",
          command: formatCliJsonCommand(runner, "generate"),
          summary: `${r.assigned.length} identifiers generated, ${r.restored.length ? `${r.restored.length} restored, ` : ""}registry ${r.registry.changed ? "updated" : "unchanged"}`,
        });
      }
    } else if (action === "prune-baseline") {
      const r = await updateBaseline(loaded, { prune: true });
      fixed.push({
        id: "check",
        action: "prune-baseline",
        command: formatCliJsonCommand(runner, "baseline --prune"),
        summary: `${r.removed.length} stale baseline entries removed`,
      });
    }
  }
  return fixed;
}

async function diagnose(
  root: string,
  version: string,
  prechecked?: CheckProjectResult,
): Promise<{ loaded: LoadedConfig | null; checks: DoctorCheck[]; scan?: ScanResult; checkResult: CheckResult | null; runner: string }> {
  const { runner } = detectCliRunner(root);
  const pkg = readPackageJson(root);
  const checks: DoctorCheck[] = [];
  let loaded: LoadedConfig | null = null;
  const configCheck = checkConfig(root, version, runner);
  checks.push(configCheck.check);
  loaded = configCheck.loaded;
  const ws = findWorkspace(root);
  checks.push(checkWorkspace(root, ws, loaded));
  const rootPkg = ws && ws.root !== resolve(root) ? readPackageJson(ws.root) : null;

  let checked: CheckProjectResult | null = null;
  if (loaded) checked = prechecked ?? await checkProject(loaded, { includeSource: true });

  const scanFiles = checked?.scan.files ?? [];
  const hasJs = checked ? scanFiles.some((f) => f.language === undefined) : true;
  const jsIdentified = scanFiles
    .filter((f) => f.language === undefined)
    .flatMap((f) => f.sites)
    .filter((s) => s.code !== null && s.type !== "failure-site").length;
  const foreignNative = [
    ...new Set(
      scanFiles
        .filter((f) => f.language !== undefined && f.instrument && f.sites.some((s) => s.type !== "failure-site"))
        .map((f) => f.language!),
    ),
  ];

  checks.push(checkCli(root, pkg, version, rootPkg, hasJs));
  checks.push(checkRuntime(root, pkg, version, jsIdentified, foreignNative, hasJs));
  if (loaded && checked) {
    checks.push(checkSource(checked.result, runner));
    checks.push(checkAmbiguous(checked.result, runner));
  } else {
    checks.push(skipped("check", "Skipped: the configuration is invalid"));
    checks.push(skipped("ambiguous", "Skipped: the configuration is invalid"));
  }
  checks.push(
    loaded
      ? checkExposure(checked?.exposure ?? (await exposureReport(loaded, checked ? { registry: checked.registry, scan: checked.scan } : {})), runner)
      : skipped("exposure", "Skipped: the configuration is invalid"),
  );
  checks.push(checkCi(root, pkg, runner));
  const namespace = loaded?.fromFile ? loaded.config.namespace : (suggestNamespace(suggestProjectName(root)) ?? "APP");
  checks.push(checkAgents(root, version, namespace));
  if (checked) {
    const stripped = new Map<ScanResult["files"][number], string>();
    const strip = (file: ScanResult["files"][number]): string => {
      let code = stripped.get(file);
      if (code === undefined) {
        code = codeOnly(file.source);
        stripped.set(file, code);
      }
      return code;
    };
    checks.push(checkMonitoring(pkg, checked.scan, version, strip));
    checks.push(checkFramework(pkg, checked.scan, version, strip));
  } else {
    checks.push(skipped("monitoring", "Skipped: the configuration is invalid"));
    checks.push(skipped("framework", "Skipped: the configuration is invalid"));
  }
  return { loaded, checks, scan: checked?.scan, checkResult: checked?.result ?? null, runner };
}

function skipped(id: DoctorCheckId, message: string): DoctorCheck {
  return { id, status: "skip", message, details: [], fix: null };
}

// ---------------------------------------------------------------- config

function checkConfig(root: string, version: string, runner: string): { check: DoctorCheck; loaded: LoadedConfig | null } {
  let loaded: LoadedConfig;
  try {
    loaded = loadConfig(root);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    return {
      loaded: null,
      check: {
        id: "config",
        status: "fail",
        message: err.message,
        details: err.details,
        fix: { action: "fix-config", command: null, autoFixable: false, instructions: `Fix ${CONFIG_FILE} as the details say (each line names the field and the allowed values), then run \`${formatCliCommand(runner, "doctor")}\` again.`, docs: docsUrl(version, "configuration.md") },
      },
    };
  }
  if (!loaded.fromFile) {
    return {
      loaded,
      check: {
        id: "config",
        status: "warn",
        message: `No ${CONFIG_FILE}: using the defaults (namespace APP, every JS/TS file)`,
        details: [],
        fix: {
          action: "create-config",
          command: formatCliJsonCommand(runner, "init --namespace <NAMESPACE>"),
          autoFixable: false,
          instructions: `Run \`${formatCliCommand(runner, "init --namespace <NAMESPACE>")}\` with a short upper-case namespace for this project (ask the owner if there is no obvious one), then commit callsign.config.json.`,
          docs: docsUrl(version, "configuration.md"),
        },
      },
    };
  }
  const { namespace, enforcement } = loaded.config;
  return {
    loaded,
    check: { id: "config", status: "pass", message: "Configuration valid", details: [`${CONFIG_FILE}: namespace ${namespace}, enforcement ${enforcement}`], fix: null },
  };
}

// ---------------------------------------------------------------- workspace

function checkWorkspace(root: string, ws: Workspace | null, loaded: LoadedConfig | null): DoctorCheck {
  if (!ws) return { id: "workspace", status: "skip", message: "Not in a package manager workspace", details: [], fix: null };
  const here = toPosix(relative(ws.root, resolve(root))) || ".";
  const projects = listProjects(ws.root) ?? (existsSync(join(ws.root, CONFIG_FILE)) ? [{ root: ws.root, dir: ".", name: null }] : []);
  const namespaces = projects.map((p) => {
    try {
      return { dir: p.dir, namespace: loadConfig(p.root).config.namespace as string | null };
    } catch {
      return { dir: p.dir, namespace: null };
    }
  });
  const details = namespaces.map((n) => `${n.dir === "." ? "workspace root" : n.dir}: ${n.namespace ?? "invalid config"}${n.dir === here ? " (this project)" : ""}`);
  // Defaults (no callsign.config.json here) are not a namespace anyone chose, so they cannot clash.
  const mine = loaded?.fromFile ? loaded.config.namespace : undefined;
  const clash = mine ? namespaces.filter((n) => n.dir !== here && n.namespace === mine).map((n) => n.dir) : [];
  if (clash.length) {
    return {
      id: "workspace",
      status: "fail",
      message: `Namespace ${mine} is also used by ${clash.join(", ")}, so their error codes cannot be told apart`,
      details,
      fix: {
        action: "choose-namespace",
        command: null,
        autoFixable: false,
        instructions: `Give each project in the workspace its own namespace in its ${CONFIG_FILE}. Only change a namespace before its codes ship; otherwise ask the owner.`,
      },
    };
  }
  const where = here === "." ? "the workspace root" : `workspace package ${here}`;
  return {
    id: "workspace",
    status: "pass",
    message: `${where[0]!.toUpperCase()}${where.slice(1)} (${ws.source}, ${projects.length} Callsign ${projects.length === 1 ? "project" : "projects"})`,
    details,
    fix: null,
  };
}

// ---------------------------------------------------------------- packages

/** Where a package is declared in package.json, if anywhere. */
function declaredIn(pkg: PackageJson | null, name: string): "dependencies" | "devDependencies" | "optionalDependencies" | null {
  for (const field of ["dependencies", "devDependencies", "optionalDependencies"] as const) {
    if (pkg?.[field]?.[name] !== undefined) return field;
  }
  return null;
}

/** Where the primary or legacy package is declared in package.json, if anywhere. */
function declaredAny(pkg: PackageJson | null, primary: string, legacy: string): { name: string; field: "dependencies" | "devDependencies" | "optionalDependencies" } | null {
  const f1 = declaredIn(pkg, primary);
  if (f1) return { name: primary, field: f1 };
  const f2 = declaredIn(pkg, legacy);
  if (f2) return { name: legacy, field: f2 };
  return null;
}

/** The installed version of a package, looking in node_modules from root upwards (workspaces hoist). */
function installedVersion(root: string, name: string): string | null {
  let dir = root;
  for (;;) {
    const path = join(dir, "node_modules", name, "package.json");
    if (existsSync(path)) {
      try {
        return String((JSON.parse(readFileSync(path, "utf8")) as { version?: string }).version ?? "unknown");
      } catch {
        return "unknown";
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Self-contained: prefer exact versioned install and warn against unscoped `callsign` on npm. */
function installHow(version: string): string {
  return `Install \`${RUNTIME_MODULE}@${version}\` and \`${CLI_PACKAGE}@${version}\` (never unscoped \`callsign\`, which is an unrelated package), or download callsign-runtime-${version}.tgz and callsign-cli-${version}.tgz from ${releaseUrl(version)}, check them against SHA256SUMS on that page, and install both with the project's package manager`;
}
function installFix(action: "install-cli" | "install-runtime", version: string, instructions: string, page = "install.md"): DoctorFix {
  return { action, command: null, autoFixable: false, instructions, docs: docsUrl(version, page) };
}

const GO_MODULE = "github.com/EvanGribar/Callsign/runtimes/go/callsign";

function localCliStatus(root: string): { name: string; declared: boolean; installed: string | null } {
  const dir = join(root, ".callsign", "cli");
  const pkg = readPackageJson(dir);
  const found = declaredAny(pkg, CLI_PACKAGE, LEGACY_CLI_PACKAGE);
  if (found) {
    return { name: found.name, declared: true, installed: installedVersion(dir, found.name) };
  }
  const devInstalled = installedVersion(dir, CLI_PACKAGE);
  if (devInstalled) return { name: CLI_PACKAGE, declared: false, installed: devInstalled };
  const legacyInstalled = installedVersion(dir, LEGACY_CLI_PACKAGE);
  if (legacyInstalled) return { name: LEGACY_CLI_PACKAGE, declared: false, installed: legacyInstalled };
  return { name: CLI_PACKAGE, declared: false, installed: null };
}

function pythonRuntimeStatus(root: string): string | null {
  for (const rel of ["callsign.py", "callsign/__init__.py", "src/callsign/__init__.py"]) {
    if (existsSync(join(root, rel))) return `Python: callsign-runtime (vendored at ${rel})`;
  }
  for (const dir of upToRepoRoot(root)) {
    const manifestFiles = ["pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "uv.lock", "poetry.lock", "pdm.lock"];
    try {
      for (const f of readdirSync(dir)) {
        if (/^requirements.*\.txt$/i.test(f)) manifestFiles.push(f);
      }
      const reqDir = join(dir, "requirements");
      if (isDirectory(reqDir)) {
        for (const f of readdirSync(reqDir)) if (/\.txt$/i.test(f)) manifestFiles.push(`requirements/${f}`);
      }
    } catch {}
    for (const rel of manifestFiles) {
      const text = readTextFile(join(dir, rel), (p) => readFileSync(p, "utf8"));
      if (text && /\bcallsign[-_]runtime\b/i.test(text)) return `Python: callsign-runtime (${shown(root, dir, rel)})`;
    }
    for (const venv of [".venv", "venv"]) {
      const venvDir = join(dir, venv);
      if (!isDirectory(venvDir)) continue;
      if (existsSync(join(venvDir, "Lib", "site-packages", "callsign", "__init__.py"))) {
        return `Python: callsign-runtime (${shown(root, dir, venv)})`;
      }
      const libDir = join(venvDir, "lib");
      if (isDirectory(libDir)) {
        try {
          for (const py of readdirSync(libDir)) {
            if (/^python\d/i.test(py) && existsSync(join(libDir, py, "site-packages", "callsign", "__init__.py"))) {
              return `Python: callsign-runtime (${shown(root, dir, venv)})`;
            }
          }
        } catch {}
      }
    }
  }
  return null;
}

function goRuntimeStatus(root: string): string | null {
  for (const dir of upToRepoRoot(root)) {
    const mod = readTextFile(join(dir, "go.mod"), (p) => readFileSync(p, "utf8"));
    if (mod && mod.includes(GO_MODULE)) return `Go: callsign (${shown(root, dir, "go.mod")})`;
    const vendored = join(dir, "vendor", ...GO_MODULE.split("/"));
    if (isDirectory(vendored)) {
      try {
        if (readdirSync(vendored).some((f) => f.endsWith(".go"))) return `Go: callsign (${shown(root, dir, "vendor")})`;
      } catch {}
    }
  }
  return null;
}

const MANUAL_RUNTIME_STEPS: Record<string, string> = {
  java: "Java: add the JVM runtime from `runtimes/jvm` in the Callsign repository (`mvn install` in `runtimes/jvm` or copy the single source file; see `runtimes/examples`).",
  kotlin: "Kotlin: add the JVM runtime from `runtimes/jvm` in the Callsign repository (`mvn install` in `runtimes/jvm` or copy the single source file; see `runtimes/examples`).",
  csharp: "C#: add the .NET runtime from `runtimes/dotnet` in the Callsign repository (a `ProjectReference` or copy the single source file; see `runtimes/examples`).",
  php: "PHP: add the PHP runtime from `runtimes/php` in the Callsign repository (a Composer `path` repository or copy the single source file; see `runtimes/examples`).",
  ruby: "Ruby: add the Ruby runtime from `runtimes/ruby` in the Callsign repository (`gem build` in `runtimes/ruby` or copy the single source file; see `runtimes/examples`).",
};

export function foreignRuntimeDetails(root: string, version: string, foreignIds: string[]): {
  verified: string[];
  missingIds: string[];
  unverifiedNames: string[];
  instructions: string;
} {
  const verified: string[] = [];
  const missingIds: string[] = [];
  const unverifiedNames: string[] = [];
  const steps: string[] = [];

  for (const id of foreignIds) {
    if (id === "python") {
      const hit = pythonRuntimeStatus(root);
      if (hit) verified.push(hit);
      else {
        missingIds.push("python");
        steps.push(`Python: run \`pip install https://github.com/EvanGribar/Callsign/releases/download/v${version}/callsign_runtime-${version}-py3-none-any.whl\` (or add it to pyproject.toml / requirements.txt).`);
      }
    } else if (id === "go") {
      const hit = goRuntimeStatus(root);
      if (hit) verified.push(hit);
      else {
        missingIds.push("go");
        steps.push(`Go: run \`go get ${GO_MODULE}@v${version}\`.`);
      }
    } else {
      const name = languageById(id)?.name ?? id;
      unverifiedNames.push(name);
      const manual = MANUAL_RUNTIME_STEPS[id];
      if (manual) steps.push(manual);
      else steps.push(`Make sure the ${name} runtime library from runtimes/ in the Callsign repository is added to the project.`);
    }
  }
  return { verified, missingIds, unverifiedNames, instructions: steps.join(" ") };
}

function checkCli(root: string, pkg: PackageJson | null, version: string, workspacePkg: PackageJson | null, hasJs: boolean): DoctorCheck {
  // In a workspace, the CLI is often a dev dependency of the workspace root only.
  const own = declaredAny(pkg, CLI_PACKAGE, LEGACY_CLI_PACKAGE);
  const atRoot = own ? null : declaredAny(workspacePkg, CLI_PACKAGE, LEGACY_CLI_PACKAGE);
  const pkgName = own?.name ?? atRoot?.name ?? CLI_PACKAGE;
  const field = own?.field ?? (atRoot ? (`${atRoot.field} of the workspace root` as const) : null);
  const installed = installedVersion(root, pkgName);
  if (!field && !pkg && !hasJs) {
    const local = localCliStatus(root);
    if (local.installed) {
      return { id: "cli", status: "pass", message: "CLI installed", details: [`${local.name} ${local.installed} (.callsign/cli)`], fix: null };
    }
    if (local.declared) {
      return {
        id: "cli",
        status: "warn",
        message: `${local.name} is configured in .callsign/cli but not installed`,
        details: [`Running CLI: ${version}`],
        fix: { action: "install-cli", command: null, autoFixable: false, instructions: "Run `npm --prefix .callsign/cli ci` (or `npm --prefix .callsign/cli install`).", docs: docsUrl(version, "install.md") },
      };
    }
    return { id: "cli", status: "skip", message: "No package.json (non-JavaScript project)", details: [`Running CLI: ${version}`], fix: null };
  }
  if (!field) {
    return {
      id: "cli",
      status: "warn",
      message: `${CLI_PACKAGE} is not in package.json, so CI and teammates cannot run the same CLI`,
      details: [`Running CLI: ${version}`],
      fix: { action: "install-cli", command: null, autoFixable: false, instructions: `Add ${CLI_PACKAGE} as a dev dependency. ${installHow(version)}.`, docs: docsUrl(version, "install.md") },
    };
  }
  if (!installed) {
    return {
      id: "cli",
      status: "warn",
      message: `${pkgName} is in package.json but not installed`,
      details: [],
      fix: { action: "install-cli", command: null, autoFixable: false, instructions: "Run the project's package manager install (npm install, pnpm install, ...)." },
    };
  }
  return { id: "cli", status: "pass", message: "CLI installed", details: [`${pkgName} ${installed} (${field})`], fix: null };
}

function checkRuntime(
  root: string,
  pkg: PackageJson | null,
  version: string,
  identified: number,
  foreignNative: string[],
  hasJs: boolean,
): DoctorCheck {
  const declared = declaredAny(pkg, RUNTIME_MODULE, LEGACY_RUNTIME_MODULE);
  const runtimeName = declared?.name ?? RUNTIME_MODULE;
  const field = declared?.field ?? null;
  const installed = installedVersion(root, runtimeName);
  const needed = identified > 0;
  const fix = (instructions: string, page = "install.md"): DoctorFix => installFix("install-runtime", version, instructions, page);
  const foreign = foreignRuntimeDetails(root, version, foreignNative);
  if (!pkg && !needed && !hasJs) {
    if (foreignNative.length > 0) {
      if (foreign.missingIds.length === 0 && foreign.unverifiedNames.length === 0) {
        return { id: "runtime", status: "pass", message: "Runtime installed", details: foreign.verified, fix: null };
      }
      const names = [...foreign.missingIds.map((id) => languageById(id)?.name ?? id), ...foreign.unverifiedNames];
      const msg =
        foreign.missingIds.length > 0 && foreign.unverifiedNames.length === 0
          ? `${names.join(", ")} runtime library is not configured for this project`
          : `${names.join(", ")} errors use Callsign's runtime library`;
      return {
        id: "runtime",
        status: "warn",
        message: msg,
        details: foreign.verified,
        fix: fix(foreign.instructions, "languages.md"),
      };
    }
    return { id: "runtime", status: "skip", message: "No runtime library needed (annotations only)", details: [], fix: null };
  }
  if (!field) {
    return {
      id: "runtime",
      status: needed ? "fail" : "warn",
      message: needed
        ? `${RUNTIME_MODULE} is not in package.json, but ${identified} errors call identify() from it`
        : `${RUNTIME_MODULE} is not in package.json`,
      details: foreign.verified,
      fix: fix(`Add ${RUNTIME_MODULE} as a regular dependency (the app imports it at run time). ${installHow(version)}.`),
    };
  }
  if (!installed) {
    return {
      id: "runtime",
      status: needed ? "fail" : "warn",
      message: `${runtimeName} is in package.json but not installed`,
      details: foreign.verified,
      fix: fix("Run the project's package manager install (npm install, pnpm install, ...)."),
    };
  }
  if (field === "devDependencies") {
    return {
      id: "runtime",
      status: "warn",
      message: `${runtimeName} is a dev dependency, but the app imports it at run time`,
      details: [`${runtimeName} ${installed}`, ...foreign.verified],
      fix: fix(`Move ${runtimeName} from devDependencies to dependencies in package.json, then install.`),
    };
  }
  if (installed !== version && installed !== "unknown") {
    const matchingCli = runtimeName === LEGACY_RUNTIME_MODULE ? LEGACY_CLI_PACKAGE : CLI_PACKAGE;
    return {
      id: "runtime",
      status: "warn",
      message: `${runtimeName} ${installed} does not match the CLI (${version})`,
      details: foreign.verified,
      fix: { action: "match-versions", command: null, autoFixable: false, instructions: `Install ${runtimeName} and ${matchingCli} from the same GitHub release (${releaseUrl(version)}), at the same version, so the runtime and the registry format agree.`, docs: docsUrl(version, "install.md") },
    };
  }
  if (foreign.missingIds.length > 0 || foreign.unverifiedNames.length > 0) {
    const names = [...foreign.missingIds.map((id) => languageById(id)?.name ?? id), ...foreign.unverifiedNames];
    return {
      id: "runtime",
      status: "warn",
      message: `${names.join(", ")} runtime library is not configured for this project`,
      details: [`${runtimeName} ${installed} (${field})`, ...foreign.verified],
      fix: fix(foreign.instructions, "languages.md"),
    };
  }
  return { id: "runtime", status: "pass", message: "Runtime installed", details: [`${runtimeName} ${installed} (${field})`, ...foreign.verified], fix: null };
}

// ---------------------------------------------------------------- source and registry

function checkSource(r: CheckResult, runner: string): DoctorCheck {
  const { identified, filesAnalyzed } = r.summary;
  if (r.ok) {
    return {
      id: "check",
      status: "pass",
      message: "Registry in sync with the source",
      details: [`${identified} identified error locations in ${filesAnalyzed} files`],
      fix: null,
    };
  }
  const byType = new Map<string, number>();
  for (const i of r.issues) byType.set(i.type, (byType.get(i.type) ?? 0) + 1);
  const details = [...byType].map(([type, n]) => `${n} ${type}`);
  const doctorActions = DOCTOR_AUTO_FIX_ORDER.filter((a) => r.autoFixActions.includes(a));
  const allDoctorAuto =
    r.issues.length > 0 &&
    r.issues.every((i) => i.fix.autoFixable && (DOCTOR_AUTO_FIX_ORDER as readonly string[]).includes(i.fix.action));
  let fix: DoctorFix;
  if (allDoctorAuto && doctorActions.length === 1 && doctorActions[0] === "generate") {
    fix = {
      action: "generate",
      actions: ["generate"],
      command: formatCliJsonCommand(runner, "generate"),
      autoFixable: true,
      instructions: `Run \`${formatCliCommand(runner, "generate")}\` (or \`${formatCliCommand(runner, "doctor --fix")}\`), then commit the source and registry together.`,
    };
  } else if (allDoctorAuto && doctorActions.length === 1 && doctorActions[0] === "prune-baseline") {
    fix = {
      action: "prune-baseline",
      actions: ["prune-baseline"],
      command: formatCliJsonCommand(runner, "baseline --prune"),
      autoFixable: true,
      instructions: `Run \`${formatCliCommand(runner, "baseline --prune")}\` (or \`${formatCliCommand(runner, "doctor --fix")}\`), then commit the baseline.`,
    };
  } else if (allDoctorAuto && doctorActions.length > 1) {
    const sequence = doctorActions.map((a) => formatAutoFixCommand(a, runner)).join(" && ");
    fix = {
      action: "fix-check-issues",
      actions: doctorActions,
      command: formatCliJsonCommand(runner, "check --fix"),
      autoFixable: true,
      instructions: `Run \`${formatCliCommand(runner, "check --fix")}\` (or \`${formatCliCommand(runner, "doctor --fix")}\`) to apply all safe fixes (\`${sequence}\`), then commit the updated files.`,
    };
  } else {
    fix = {
      action: "fix-check-issues",
      command: formatCliJsonCommand(runner, "check"),
      autoFixable: false,
      instructions: `Run \`${formatCliJsonCommand(runner, "check")}\` and follow each issue's fix. Some need a person or agent to edit a file first.`,
    };
  }
  return { id: "check", status: "fail", message: `callsign check fails with ${r.issues.length} issues`, details, fix };
}

function checkAmbiguous(r: CheckResult, runner: string): DoctorCheck {
  const n = r.summary.ambiguous;
  if (n === 0) return { id: "ambiguous", status: "pass", message: "No ambiguous error locations", details: [], fix: null };
  if (r.enforcement === "default") {
    return {
      id: "ambiguous",
      status: "warn",
      message: `${n} ambiguous error locations are not enforced`,
      details: [`Callsign cannot prove these create errors, so they have no code and check does not fail on them. See \`${formatCliCommand(runner, "scan")}\`.`],
      fix: {
        action: "choose-enforcement",
        command: null,
        autoFixable: false,
        instructions:
          `Make them provable (import the class or factory directly, or add the package to packageErrors), add \`// callsign-track\` on the line above and run \`${formatCliCommand(runner, "generate")}\`, or mark them \`// callsign-ignore\`; or ask the project owner whether to set "enforcement": "strict" or "baseline" (then run \`${formatCliCommand(runner, "baseline")}\`) in callsign.config.json.`,
      },
    };
  }
  const covered = r.baseline ? `; ${r.baseline.covered} allowed by ${r.baseline.file}` : "";
  return {
    id: "ambiguous",
    status: "pass",
    message: `${n} ambiguous error locations, enforced (${r.enforcement})`,
    details: [`Enforcement ${r.enforcement}${covered}`],
    fix: null,
  };
}

/** Reference integrity of failure annotations. It never claims that a person sees a code. */
function checkExposure(r: ExposureReport, runner: string): DoctorCheck {
  const n = r.summary.failureAnnotations;
  const incomplete = r.problems.length > 0;
  if (n === 0 && !incomplete) return { id: "exposure", status: "skip", message: "No failure annotations (// callsign:failure) to check", details: [], fix: null };
  const s = r.summary.byStatus;
  const details = [`Source check only; visibility is unverified. Covers failure annotations, not every error.`, `${s.referenced} write their code in their function, ${s["not-referenced"]} do not, ${s.ambiguous} unclear, ${s["stale-reference"]} stale, ${s.unassigned} without a code`];
  if (incomplete) details.unshift(`Incomplete: ${r.problems.length} file(s) could not be read or parsed (${r.problems.map((p) => p.file).join(", ")}), so their annotations were not checked`);
  for (const dg of r.diagnostics) details.push(`${dg.file}:${dg.line}: ${dg.message}`);
  if (incomplete) return { id: "exposure", status: "warn", message: `Exposure analysis is incomplete: ${r.problems.length} file(s) could not be parsed`, details, fix: { action: "fix-check-issues", command: formatCliJsonCommand(runner, "exposure"), autoFixable: false, instructions: `Fix the syntax errors in the listed files, then run \`${formatCliCommand(runner, "exposure")}\` again.` } };
  if (r.summary.violations === 0 && r.summary.warnings === 0 && r.diagnostics.length === 0) return { id: "exposure", status: "pass", message: `${n} failure annotations have consistent code references`, details, fix: null };
  return {
    id: "exposure",
    status: "warn",
    message: `${r.summary.violations + r.summary.warnings + r.diagnostics.length} note(s) on ${n} failure annotations (code references)`,
    details,
    fix: { action: "fix-check-issues", command: formatCliJsonCommand(runner, "exposure"), autoFixable: false, instructions: `Run \`${formatCliCommand(runner, "exposure")}\` to see each one with its reason. A stale reference (an older code of the same failure shown instead of the current one) should be fixed; a misspelled intent such as \`[internl]\` is read as unspecified; a missing code is expected for failures marked \`[internal]\`.` },
  };
}

/** `file` in `dir`, as a path relative to the project root. */
function shown(root: string, dir: string, file: string): string {
  return toPosix(relative(root, join(dir, file)));
}

// ---------------------------------------------------------------- monitoring

function checkMonitoring(pkg: PackageJson | null, scan: ScanResult, version: string, strip: (file: ScanResult["files"][number]) => string = (f) => codeOnly(f.source)): DoctorCheck {
  const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.optionalDependencies });
  const used = MONITORING.filter((m) => deps.some(m.match));
  if (used.length === 0) {
    return { id: "monitoring", status: "skip", message: "No Sentry, OpenTelemetry, Pino or PostHog dependency", details: [], fix: null };
  }
  const observabilityModules = [`${RUNTIME_MODULE}/observability`, `${LEGACY_RUNTIME_MODULE}/observability`];
  const sources = scan.files
    .filter((f) => observabilityModules.some((m) => f.source.includes(m)))
    .map(strip)
    .filter((s) => observabilityModules.some((m) => importsModule(s, m)));
  const wired = used.filter((m) => sources.some((s) => usesName(s, m.helper)));
  const missing = used.filter((m) => !wired.includes(m));
  const details = used.map((m) => `${m.name}: ${wired.includes(m) ? `${m.helper}() in use` : `${m.helper}() not found`}`);
  if (missing.length === 0) {
    return { id: "monitoring", status: "pass", message: `Monitoring sends callsign.code (${wired.map((m) => m.name).join(", ")})`, details, fix: null };
  }
  return {
    id: "monitoring",
    status: "warn",
    message: `${missing.map((m) => m.name).join(", ")} ${missing.length === 1 ? "is" : "are"} not sending callsign.code`,
    details,
    fix: {
      action: "add-monitoring-helper",
      command: null,
      autoFixable: false,
      instructions: `Import from ${RUNTIME_MODULE}/observability and use ${missing.map((m) => `${m.helper}() ${m.where}`).join("; ")}.`,
      docs: docsUrl(version, "runtime.md"),
    },
  };
}

// ---------------------------------------------------------------- framework

function checkFramework(pkg: PackageJson | null, scan: ScanResult, version: string, strip: (file: ScanResult["files"][number]) => string = (f) => codeOnly(f.source)): DoctorCheck {
  const deps = new Set(Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies, ...pkg?.optionalDependencies }));
  const used = FRAMEWORKS.filter((f) => deps.has(f.dep));
  if (used.length === 0) {
    return { id: "framework", status: "skip", message: "No Next.js, Express, Hono or Fastify dependency", details: [], fix: null };
  }
  // The adapter itself has to be used. Importing something else from the same entry (`identify` from
  // `@callsign-dev/runtime/next`, which `generate` adds) does not wire an error response, and neither does a
  // mention in a comment or a string.
  const modulesFor = (f: (typeof FRAMEWORKS)[number]) => [`${RUNTIME_MODULE}/${f.module}`, `${LEGACY_RUNTIME_MODULE}/${f.module}`];
  const modules = used.flatMap(modulesFor);
  const sources = scan.files.filter((f) => modules.some((m) => f.source.includes(m))).map(strip);
  const matched = new Map<string, string>();
  const wired = used.filter((f) => {
    const found = modulesFor(f).find((m) => sources.some((s) => importsModule(s, m) && f.helpers.some((h) => usesName(s, h))));
    if (found) matched.set(f.name, found);
    return found !== undefined;
  });
  const missing = used.filter((f) => !wired.includes(f));
  const details = used.map((f) => `${f.name}: ${matched.get(f.name) ?? `${RUNTIME_MODULE}/${f.module}`} ${wired.includes(f) ? "in use" : "not found"}`);
  if (missing.length === 0) {
    return { id: "framework", status: "pass", message: `Error responses carry the code (${wired.map((f) => f.name).join(", ")})`, details, fix: null };
  }
  return {
    id: "framework",
    status: "warn",
    message: `${missing.map((f) => f.name).join(", ")} error responses do not carry the code`,
    details,
    fix: {
      action: "add-framework-adapter",
      command: null,
      autoFixable: false,
      instructions: missing.map((f) => `${f.name}: import from ${RUNTIME_MODULE}/${f.module} and ${f.where}.`).join(" "),
      docs: docsUrl(version, "runtime.md"),
    },
  };
}
