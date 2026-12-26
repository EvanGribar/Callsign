import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { z } from "zod";
import { isInsideRoot, isSymlink, resolveInside } from "./boundary.js";
import { formatIssues, toPosix } from "./util.js";
import { findWorkspaceRoot } from "./workspace-cache.js";

export const CONFIG_FILE = "callsign.config.json";
export const CONFIG_SCHEMA_URL = "https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json";
export const RUNTIME_MODULE = "@callsign/runtime";
/** Biome-style token meaning "extend the nearest workspace root's callsign.config.json". */
export const EXTENDS_ROOT = "//";

/** How strictly `check` treats ambiguous error locations. */
export const ENFORCEMENT_LEVELS = ["default", "strict", "baseline"] as const;
export type Enforcement = (typeof ENFORCEMENT_LEVELS)[number];
export const EXPOSURE_LEVELS = ["report", "strict"] as const;

/** The release installer. People download it into the project they set up, so it is never project code. */
const INSTALLER_NAME = "callsign-install.mjs";
export const INSTALLER_GLOB = `**/${INSTALLER_NAME}`;

const DEFAULT_EXCLUDE = [
  "**/.callsign/**",
  "**/node_modules/**",
  "**/.venv/**",
  "**/venv/**",
  "**/__pycache__/**",
  "**/dist/**",
  "**/build/**",
  "**/out/**",
  "**/coverage/**",
  "**/.next/**",
  "**/.turbo/**",
  "**/.vercel/**",
  "**/*.d.ts",
  "**/*.d.mts",
  "**/*.d.cts",
  "**/*.min.js",
];

function isProjectRelative(p: string): boolean {
  return !isAbsolute(p) && !/^(?:[a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes("..");
}

const packageErrorEntrySchema = z.strictObject({
  classes: z.array(z.string().min(1)).optional(),
  factories: z.array(z.string().min(1)).optional(),
  classFactories: z.array(z.string().min(1)).optional(),
});

type PackageErrorEntry = z.output<typeof packageErrorEntrySchema>;

const baseConfigFields = {
  $schema: z.string().optional(),
  /** Inherit shared settings from the workspace root ("//") or a workspace-relative config file path. */
  extends: z.string().min(1).optional(),
  namespace: z
    .string()
    .regex(
      /^[A-Z][A-Z0-9]{1,9}$/,
      "namespace must be 2-10 uppercase letters or digits, starting with a letter (e.g. APP)",
    ),
  include: z
    .array(z.string().min(1).refine(isProjectRelative, "include patterns must stay inside the project (no absolute paths or ..)"))
    .min(1),
  exclude: z.array(z.string().min(1)),
  registry: z
    .string()
    .min(1)
    .refine(isProjectRelative, "registry must be a relative path inside the project (no absolute paths or ..)"),
  /** Skip files ignored by .gitignore (root and nested) and .git/info/exclude. */
  gitignore: z.boolean(),
  /**
   * Where path aliases (`compilerOptions.paths`, `baseUrl`) come from: a tsconfig file,
   * or false to not follow aliases. Default: each file's nearest tsconfig.json or jsconfig.json.
   */
  tsconfig: z
    .union([z.string().min(1).refine(isProjectRelative, "tsconfig must be a relative path inside the project"), z.literal(false)])
    .optional(),
  /** Error classes, factories and class factories exported by packages, added to the built-in list. */
  packageErrors: z.record(z.string().min(1), packageErrorEntrySchema),
  /**
   * Languages other than JavaScript: exception classes (by name, per language id) that Callsign
   * cannot see declared in the project, such as ones from a library, to treat as exception
   * classes. `{ "python": ["HTTPError"], "ruby": ["ActiveRecord::RecordNotFound"] }`.
   */
  errorClasses: z.record(z.string().min(1), z.array(z.string().min(1))),
  /**
   * How `check` treats ambiguous error locations: `default` reports them without failing,
   * `strict` fails on every one, `baseline` fails only on ones not recorded in the baseline file.
   */
  enforcement: z.enum(ENFORCEMENT_LEVELS).optional(),
  /**
   * What `check` does with failure-annotation exposure (see `callsign exposure`): `report` (default)
   * changes nothing; `strict` fails only on a provably stale reference: a function that shows a
   * retired code and not its own.
   */
  exposure: z.enum(EXPOSURE_LEVELS),
  /** Older spelling of `"enforcement": "strict"`. */
  strict: z.boolean().optional(),
  /** Where `callsign baseline` records existing ambiguous locations. */
  baseline: z
    .string()
    .min(1)
    .refine(isProjectRelative, "baseline must be a relative path inside the project (no absolute paths or ..)"),
};

function checkStrictConflict(c: { strict?: boolean; enforcement?: Enforcement }, ctx: z.RefinementCtx): void {
  if (c.strict === true && c.enforcement !== undefined && c.enforcement !== "strict") {
    ctx.addIssue({ code: "custom", path: ["strict"], message: `"strict": true conflicts with "enforcement": "${c.enforcement}"; remove "strict"` });
  }
  if (c.strict === false && c.enforcement === "strict") {
    ctx.addIssue({ code: "custom", path: ["strict"], message: `"strict": false conflicts with "enforcement": "strict"; remove "strict"` });
  }
}

/** Validates a single raw config file strictly without filling defaults (so inheritance knows which fields were set). */
const rawConfigSchema = z
  .strictObject({
    $schema: baseConfigFields.$schema,
    extends: baseConfigFields.extends,
    namespace: baseConfigFields.namespace.optional(),
    include: baseConfigFields.include.optional(),
    exclude: baseConfigFields.exclude.optional(),
    registry: baseConfigFields.registry.optional(),
    gitignore: baseConfigFields.gitignore.optional(),
    tsconfig: baseConfigFields.tsconfig,
    packageErrors: baseConfigFields.packageErrors.optional(),
    errorClasses: baseConfigFields.errorClasses.optional(),
    enforcement: baseConfigFields.enforcement,
    exposure: baseConfigFields.exposure.optional(),
    strict: baseConfigFields.strict,
    baseline: baseConfigFields.baseline.optional(),
  })
  .superRefine(checkStrictConflict);

type RawConfig = z.output<typeof rawConfigSchema>;

const configBaseSchema = z.strictObject({
  $schema: baseConfigFields.$schema,
  extends: baseConfigFields.extends,
  namespace: baseConfigFields.namespace.default("APP"),
  include: baseConfigFields.include.default(["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"]),
  exclude: baseConfigFields.exclude.default([]),
  registry: baseConfigFields.registry.default(".callsign/errors.json"),
  gitignore: baseConfigFields.gitignore.default(true),
  tsconfig: baseConfigFields.tsconfig,
  packageErrors: baseConfigFields.packageErrors.default({}),
  errorClasses: baseConfigFields.errorClasses.default({}),
  enforcement: baseConfigFields.enforcement,
  exposure: baseConfigFields.exposure.default("report"),
  strict: baseConfigFields.strict,
  baseline: baseConfigFields.baseline.default(".callsign/baseline.json"),
});

export const CONFIG_KEYS: readonly string[] = Object.keys(configBaseSchema.shape);
export const PACKAGE_ERROR_KEYS: readonly string[] = Object.keys(packageErrorEntrySchema.shape);

export const configSchema = configBaseSchema
  .superRefine(checkStrictConflict)
  .transform(({ strict, enforcement, ...rest }) => ({
    ...rest,
    enforcement: enforcement ?? (strict ? ("strict" as const) : ("default" as const)),
  }));

export type CallsignConfig = z.output<typeof configSchema>;

export interface LoadedConfig {
  root: string;
  config: CallsignConfig;
  /** Whether a config file exists (false = defaults). */
  fromFile: boolean;
  /** Effective exclude list: defaults + user excludes. */
  exclude: string[];
}

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "ConfigError";
  }
}

function validConfigKeysForPath(path: readonly PropertyKey[]): readonly string[] | undefined {
  if (path.length === 0) return CONFIG_KEYS;
  if (path.length === 2 && path[0] === "packageErrors") return PACKAGE_ERROR_KEYS;
  return undefined;
}

function readRawConfigFile(filePath: string, label: string): RawConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new ConfigError(`${label} is not valid JSON`, [String((err as Error).message)]);
  }
  const parsed = rawConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ConfigError(`${label} is invalid`, formatIssues(parsed.error.issues, { validKeysForPath: validConfigKeysForPath }));
  }
  return parsed.data;
}

function explicitEnforcement(c: RawConfig): Enforcement | undefined {
  if (c.enforcement !== undefined) return c.enforcement;
  if (c.strict === true) return "strict";
  if (c.strict === false) return "default";
  return undefined;
}

function mergeStringLists(a?: string[], b?: string[]): string[] | undefined {
  if (!a && !b) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function mergePackageErrors(
  parent?: Record<string, PackageErrorEntry>,
  child?: Record<string, PackageErrorEntry>,
): Record<string, PackageErrorEntry> | undefined {
  if (!parent && !child) return undefined;
  const out: Record<string, PackageErrorEntry> = {};
  for (const key of new Set([...Object.keys(parent ?? {}), ...Object.keys(child ?? {})])) {
    const p = parent?.[key];
    const c = child?.[key];
    if (!p) {
      out[key] = c!;
    } else if (!c) {
      out[key] = p;
    } else {
      const entry: PackageErrorEntry = {};
      const classes = mergeStringLists(p.classes, c.classes);
      const factories = mergeStringLists(p.factories, c.factories);
      const classFactories = mergeStringLists(p.classFactories, c.classFactories);
      if (classes) entry.classes = classes;
      if (factories) entry.factories = factories;
      if (classFactories) entry.classFactories = classFactories;
      out[key] = entry;
    }
  }
  return out;
}

function mergeErrorClasses(
  parent?: Record<string, string[]>,
  child?: Record<string, string[]>,
): Record<string, string[]> | undefined {
  if (!parent && !child) return undefined;
  const out: Record<string, string[]> = {};
  for (const key of new Set([...Object.keys(parent ?? {}), ...Object.keys(child ?? {})])) {
    const merged = mergeStringLists(parent?.[key], child?.[key]);
    if (merged) out[key] = merged;
  }
  return out;
}

/** Merge inherited shared settings from `parent` into `child`, keeping local-only fields on `child`. */
function mergeInheritedConfig(parent: RawConfig, child: RawConfig): RawConfig {
  const merged: RawConfig = { ...child };
  const exclude = mergeStringLists(parent.exclude, child.exclude);
  if (exclude !== undefined) merged.exclude = exclude;
  if (child.gitignore === undefined && parent.gitignore !== undefined) merged.gitignore = parent.gitignore;
  if (child.tsconfig === undefined && parent.tsconfig !== undefined) merged.tsconfig = parent.tsconfig;
  const pkgErrors = mergePackageErrors(parent.packageErrors, child.packageErrors);
  if (pkgErrors !== undefined) merged.packageErrors = pkgErrors;
  const errClasses = mergeErrorClasses(parent.errorClasses, child.errorClasses);
  if (errClasses !== undefined) merged.errorClasses = errClasses;
  const enf = explicitEnforcement(child) ?? explicitEnforcement(parent);
  if (enf !== undefined) {
    merged.enforcement = enf;
    delete merged.strict;
  }
  if (child.exposure === undefined && parent.exposure !== undefined) merged.exposure = parent.exposure;
  return merged;
}

function formatChain(paths: string[], boundaryRoot: string): string {
  return paths.map((p) => toPosix(relative(boundaryRoot, p)) || CONFIG_FILE).join(" -> ");
}

function resolveExtendsTarget(ext: string, fromFile: string, boundaryRoot: string, wsRoot: string | null): string {
  if (ext === EXTENDS_ROOT) {
    if (!wsRoot) {
      throw new ConfigError(`Cannot resolve "extends": "${EXTENDS_ROOT}" outside a workspace`, [
        `No workspace manifest (pnpm-workspace.yaml, package.json workspaces, lerna.json, nx.json, or rush.json) was found above ${dirname(fromFile)}.`,
      ]);
    }
    const target = join(wsRoot, CONFIG_FILE);
    if (!isInsideRoot(wsRoot, target) || isSymlink(target)) {
      throw new ConfigError(`Extended workspace root config escapes workspace root: ${CONFIG_FILE}`);
    }
    if (!existsSync(target)) {
      throw new ConfigError(`Extended workspace root config not found: ${CONFIG_FILE}`, [
        `Create ${CONFIG_FILE} at the workspace root (${wsRoot}) or remove "extends": "${EXTENDS_ROOT}".`,
      ]);
    }
    return resolve(target);
  }
  if (isAbsolute(ext) || /^(?:[a-zA-Z]:|[\\/])/.test(ext)) {
    throw new ConfigError(`"extends" must be "${EXTENDS_ROOT}" or a relative path inside the workspace root`, [`Got: ${ext}`]);
  }
  const target = resolve(dirname(fromFile), ext);
  if (!isInsideRoot(boundaryRoot, target) || isSymlink(target)) {
    throw new ConfigError(`Extended config path escapes workspace root: ${ext}`, [
      `Resolved path must stay inside ${boundaryRoot} and cannot be a symlink.`,
    ]);
  }
  if (!existsSync(target)) {
    throw new ConfigError(`Extended config file not found: ${ext}`, [`Looked for ${toPosix(relative(boundaryRoot, target)) || ext}`]);
  }
  return target;
}

function resolveConfigChain(filePath: string, boundaryRoot: string, wsRoot: string | null, visited: string[]): RawConfig {
  const abs = resolve(filePath);
  if (visited.includes(abs)) {
    throw new ConfigError("Configuration extends cycle detected", [formatChain([...visited, abs], boundaryRoot)]);
  }
  const label = visited.length === 0 ? CONFIG_FILE : toPosix(relative(boundaryRoot, abs)) || CONFIG_FILE;
  const raw = readRawConfigFile(abs, label);
  if (!raw.extends) return raw;
  const target = resolveExtendsTarget(raw.extends, abs, boundaryRoot, wsRoot);
  const parent = resolveConfigChain(target, boundaryRoot, wsRoot, [...visited, abs]);
  return mergeInheritedConfig(parent, raw);
}

/**
 * Whether the registry holds active codes in the release installer, which 1.0.0 and older assigned.
 * Such a project keeps scanning it: skipping it would make a passing `check` fail after an upgrade.
 */
function installerHasCodes(root: string, registry: string): boolean {
  try {
    const text = readFileSync(resolveInside(root, registry, "registry"), "utf8");
    if (!text.includes(INSTALLER_NAME)) return false;
    const entries = Object.values((JSON.parse(text) as { errors?: Record<string, { status?: string; file?: string }> }).errors ?? {});
    return entries.some((e) => e.status === "active" && posix.basename(e.file ?? "") === INSTALLER_NAME);
  } catch {
    // Missing or unreadable: the registry loader reports that.
    return false;
  }
}

export function loadConfig(root: string): LoadedConfig {
  const absRoot = resolve(root);
  const path = resolveInside(absRoot, CONFIG_FILE, CONFIG_FILE);
  const fromFile = existsSync(path);
  let merged: RawConfig = {};
  if (fromFile) {
    const raw = readRawConfigFile(path, CONFIG_FILE);
    if (raw.extends) {
      const wsRoot = findWorkspaceRoot(absRoot);
      const boundaryRoot = wsRoot ?? absRoot;
      const target = resolveExtendsTarget(raw.extends, path, boundaryRoot, wsRoot);
      const parent = resolveConfigChain(target, boundaryRoot, wsRoot, [resolve(path)]);
      merged = mergeInheritedConfig(parent, raw);
    } else {
      merged = raw;
    }
  }
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(
      `${CONFIG_FILE} is invalid`,
      formatIssues(parsed.error.issues, { validKeysForPath: validConfigKeysForPath }),
    );
  }
  return {
    root,
    config: parsed.data,
    fromFile,
    exclude: [
      ...DEFAULT_EXCLUDE,
      ...(installerHasCodes(absRoot, parsed.data.registry) ? [] : [INSTALLER_GLOB]),
      ...parsed.data.exclude,
    ],
  };
}

export function writeDefaultConfig(root: string, namespace: string, layout?: { include: string[]; exclude: string[] }): void {
  const path = resolveInside(root, CONFIG_FILE, CONFIG_FILE);
  const parsed = configSchema.safeParse({ namespace });
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => i.message);
    const upper = namespace.toUpperCase();
    if (upper !== namespace && configSchema.safeParse({ namespace: upper }).success) {
      details.push(`Did you mean "${upper}"?`);
    }
    throw new ConfigError("Invalid namespace", details);
  }
  const body = {
    $schema: CONFIG_SCHEMA_URL,
    namespace: parsed.data.namespace,
    include: layout?.include ?? parsed.data.include,
    exclude: layout?.exclude ?? ["**/*.test.*", "**/*.spec.*"],
    registry: parsed.data.registry,
  };
  writeFileSync(path, JSON.stringify(body, null, 2) + "\n");
}

/** Write a shared workspace root config (no `namespace`, so packages inherit shared defaults via `"extends": "//"`). */
export function writeWorkspaceRootConfig(root: string, exclude: string[] = ["**/*.test.*", "**/*.spec.*"]): void {
  const path = resolveInside(root, CONFIG_FILE, CONFIG_FILE);
  const body = { exclude };
  writeFileSync(path, JSON.stringify(body, null, 2) + "\n");
}

/** Write a thin package config that extends the workspace root config and declares only its local namespace (and non-default include if needed). */
export function writeExtendedConfig(root: string, namespace: string, include?: string[]): void {
  const path = resolveInside(root, CONFIG_FILE, CONFIG_FILE);
  const parsed = configSchema.safeParse({ extends: EXTENDS_ROOT, namespace, ...(include ? { include } : {}) });
  if (!parsed.success) {
    throw new ConfigError("Invalid namespace", parsed.error.issues.map((i) => i.message));
  }
  const defaultInclude = configSchema.parse({}).include;
  const includeDiffers =
    include !== undefined &&
    (include.length !== defaultInclude.length || include.some((g, i) => g !== defaultInclude[i]));
  const body: Record<string, unknown> = {
    extends: EXTENDS_ROOT,
    namespace: parsed.data.namespace,
    ...(includeDiffers ? { include } : {}),
  };
  writeFileSync(path, JSON.stringify(body, null, 2) + "\n");
}
