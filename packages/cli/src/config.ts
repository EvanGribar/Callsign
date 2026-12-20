import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { resolveInside } from "./boundary.js";
import { formatIssues } from "./util.js";
import {
  checkStrictKeys,
  expectArray,
  expectBoolean,
  expectEnum,
  expectRecord,
  expectString,
  hasOwn,
  isPlainObject,
  type ValidationIssue,
  type ValidationResult,
} from "./validate.js";

export const CONFIG_FILE = "callsign.config.json";
export const CONFIG_SCHEMA_URL = "https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json";
export const RUNTIME_MODULE = "@callsign/runtime";

/** How strictly `check` treats ambiguous error locations. */
export const ENFORCEMENT_LEVELS = ["default", "strict", "baseline"] as const;
export type Enforcement = (typeof ENFORCEMENT_LEVELS)[number];
export const EXPOSURE_LEVELS = ["report", "strict"] as const;
export type ExposureLevel = (typeof EXPOSURE_LEVELS)[number];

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
  "**/*.min.js",
];

function isProjectRelative(p: string): boolean {
  return !isAbsolute(p) && !/^(?:[a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes("..");
}

export interface PackageErrorConfig {
  classes?: string[];
  factories?: string[];
  classFactories?: string[];
}

export interface CallsignConfig {
  $schema?: string;
  namespace: string;
  include: string[];
  exclude: string[];
  registry: string;
  /** Skip files ignored by .gitignore (root and nested) and .git/info/exclude. */
  gitignore: boolean;
  /**
   * Where path aliases (`compilerOptions.paths`, `baseUrl`) come from: a tsconfig file,
   * or false to not follow aliases. Default: each file's nearest tsconfig.json or jsconfig.json.
   */
  tsconfig?: string | false;
  /** Error classes, factories and class factories exported by packages, added to the built-in list. */
  packageErrors: Record<string, PackageErrorConfig>;
  /**
   * Languages other than JavaScript: exception classes (by name, per language id) that Callsign
   * cannot see declared in the project, such as ones from a library, to treat as exception
   * classes. `{ "python": ["HTTPError"], "ruby": ["ActiveRecord::RecordNotFound"] }`.
   */
  errorClasses: Record<string, string[]>;
  /**
   * What `check` does with failure-annotation exposure (see `callsign exposure`): `report` (default)
   * changes nothing; `strict` fails only on a provably stale reference: a function that shows a
   * retired code and not its own.
   */
  exposure: ExposureLevel;
  /** Where `callsign baseline` records existing ambiguous locations. */
  baseline: string;
  /**
   * How `check` treats ambiguous error locations: `default` reports them without failing,
   * `strict` fails on every one, `baseline` fails only on ones not recorded in the baseline file.
   */
  enforcement: Enforcement;
}

export const CONFIG_KEYS: readonly string[] = [
  "$schema",
  "namespace",
  "include",
  "exclude",
  "registry",
  "gitignore",
  "tsconfig",
  "packageErrors",
  "errorClasses",
  "enforcement",
  "exposure",
  "strict",
  "baseline",
];

export const PACKAGE_ERROR_KEYS: readonly string[] = ["classes", "factories", "classFactories"];

const CONFIG_KEY_SET = new Set(CONFIG_KEYS);
const PACKAGE_ERROR_KEY_SET = new Set(PACKAGE_ERROR_KEYS);
const DEFAULT_INCLUDE = ["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"];
const CONFIG_NAMESPACE_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/;

function validateNonEmptyKey(key: string, keyPath: PropertyKey[], issues: ValidationIssue[]): boolean {
  if (key.length < 1) {
    issues.push({ path: keyPath, message: "must be at least 1 character(s)" });
    return false;
  }
  return true;
}

function validatePackageErrorConfig(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
): PackageErrorConfig | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: "expected object" });
    return undefined;
  }
  checkStrictKeys(value, PACKAGE_ERROR_KEY_SET, path, issues);
  const out: PackageErrorConfig = {};
  for (const field of ["classes", "factories", "classFactories"] as const) {
    if (hasOwn(value, field) && value[field] !== undefined) {
      const list = expectArray(
        value[field],
        [...path, field],
        issues,
        (item, itemPath, iss) => expectString(item, itemPath, iss, { minLength: 1 }),
      );
      if (list !== undefined) out[field] = list;
    }
  }
  return out;
}

export function validateConfig(raw: unknown): ValidationResult<CallsignConfig> {
  if (!isPlainObject(raw)) {
    return { ok: false, issues: [{ path: [], message: "expected object" }] };
  }
  const issues: ValidationIssue[] = [];
  checkStrictKeys(raw, CONFIG_KEY_SET, [], issues);

  const $schema =
    hasOwn(raw, "$schema") && raw.$schema !== undefined
      ? expectString(raw.$schema, ["$schema"], issues)
      : undefined;

  const namespace =
    hasOwn(raw, "namespace") && raw.namespace !== undefined
      ? expectString(raw.namespace, ["namespace"], issues, {
          pattern: CONFIG_NAMESPACE_PATTERN,
          patternMessage: "namespace must be 2-10 uppercase letters or digits, starting with a letter (e.g. APP)",
        })
      : "APP";

  const include =
    hasOwn(raw, "include") && raw.include !== undefined
      ? expectArray(
          raw.include,
          ["include"],
          issues,
          (item, itemPath, iss) =>
            expectString(item, itemPath, iss, {
              minLength: 1,
              refine: isProjectRelative,
              refineMessage: "include patterns must stay inside the project (no absolute paths or ..)",
            }),
          { minLength: 1 },
        )
      : [...DEFAULT_INCLUDE];

  const exclude =
    hasOwn(raw, "exclude") && raw.exclude !== undefined
      ? expectArray(raw.exclude, ["exclude"], issues, (item, itemPath, iss) =>
          expectString(item, itemPath, iss, { minLength: 1 }),
        )
      : [];

  const registry =
    hasOwn(raw, "registry") && raw.registry !== undefined
      ? expectString(raw.registry, ["registry"], issues, {
          minLength: 1,
          refine: isProjectRelative,
          refineMessage: "registry must be a relative path inside the project (no absolute paths or ..)",
        })
      : ".callsign/errors.json";

  const gitignore =
    hasOwn(raw, "gitignore") && raw.gitignore !== undefined
      ? expectBoolean(raw.gitignore, ["gitignore"], issues)
      : true;

  let tsconfig: string | false | undefined;
  if (hasOwn(raw, "tsconfig") && raw.tsconfig !== undefined) {
    if (raw.tsconfig === false) {
      tsconfig = false;
    } else if (typeof raw.tsconfig === "string") {
      tsconfig = expectString(raw.tsconfig, ["tsconfig"], issues, {
        minLength: 1,
        refine: isProjectRelative,
        refineMessage: "tsconfig must be a relative path inside the project",
      });
    } else {
      issues.push({ path: ["tsconfig"], message: "expected string or false" });
    }
  }

  const packageErrors =
    hasOwn(raw, "packageErrors") && raw.packageErrors !== undefined
      ? expectRecord(raw.packageErrors, ["packageErrors"], issues, validateNonEmptyKey, validatePackageErrorConfig)
      : {};

  const errorClasses =
    hasOwn(raw, "errorClasses") && raw.errorClasses !== undefined
      ? expectRecord(raw.errorClasses, ["errorClasses"], issues, validateNonEmptyKey, (val, valPath, iss) =>
          expectArray(val, valPath, iss, (item, itemPath, itemIssues) =>
            expectString(item, itemPath, itemIssues, { minLength: 1 }),
          ),
        )
      : {};

  const enforcement =
    hasOwn(raw, "enforcement") && raw.enforcement !== undefined
      ? expectEnum(raw.enforcement, ENFORCEMENT_LEVELS, ["enforcement"], issues)
      : undefined;

  const exposure =
    hasOwn(raw, "exposure") && raw.exposure !== undefined
      ? expectEnum(raw.exposure, EXPOSURE_LEVELS, ["exposure"], issues)
      : "report";

  const strict =
    hasOwn(raw, "strict") && raw.strict !== undefined
      ? expectBoolean(raw.strict, ["strict"], issues)
      : undefined;

  const baseline =
    hasOwn(raw, "baseline") && raw.baseline !== undefined
      ? expectString(raw.baseline, ["baseline"], issues, {
          minLength: 1,
          refine: isProjectRelative,
          refineMessage: "baseline must be a relative path inside the project (no absolute paths or ..)",
        })
      : ".callsign/baseline.json";

  if (strict === true && enforcement !== undefined && enforcement !== "strict") {
    issues.push({
      path: ["strict"],
      message: `"strict": true conflicts with "enforcement": "${enforcement}"; remove "strict"`,
    });
  }
  if (strict === false && enforcement === "strict") {
    issues.push({
      path: ["strict"],
      message: `"strict": false conflicts with "enforcement": "strict"; remove "strict"`,
    });
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  return {
    ok: true,
    data: {
      ...($schema !== undefined ? { $schema } : {}),
      namespace: namespace!,
      include: include!,
      exclude: exclude!,
      registry: registry!,
      gitignore: gitignore!,
      ...(tsconfig !== undefined ? { tsconfig } : {}),
      packageErrors: packageErrors!,
      errorClasses: errorClasses!,
      exposure: exposure!,
      baseline: baseline!,
      enforcement: enforcement ?? (strict ? "strict" : "default"),
    },
  };
}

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

export function loadConfig(root: string): LoadedConfig {
  const path = resolveInside(root, CONFIG_FILE, CONFIG_FILE);
  let raw: unknown = {};
  const fromFile = existsSync(path);
  if (fromFile) {
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
      throw new ConfigError(`${CONFIG_FILE} is not valid JSON`, [String((err as Error).message)]);
    }
  }
  const parsed = validateConfig(raw);
  if (!parsed.ok) {
    throw new ConfigError(
      `${CONFIG_FILE} is invalid`,
      formatIssues(parsed.issues, { validKeysForPath: validConfigKeysForPath }),
    );
  }
  return {
    root,
    config: parsed.data,
    fromFile,
    exclude: [...DEFAULT_EXCLUDE, ...parsed.data.exclude],
  };
}

export function writeDefaultConfig(root: string, namespace: string, layout?: { include: string[]; exclude: string[] }): void {
  const path = resolveInside(root, CONFIG_FILE, CONFIG_FILE);
  const parsed = validateConfig({ namespace });
  if (!parsed.ok) {
    throw new ConfigError("Invalid namespace", parsed.issues.map((i) => i.message));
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
