import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { resolveInside } from "./boundary.js";
import { formatIssues } from "./util.js";

export const CONFIG_FILE = "callsign.config.json";
export const CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/EvanGribar/Callsign/main/spec/schemas/config.schema.json";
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

const packageErrorEntrySchema = z
  .object({
    classes: z.array(z.string().min(1)).optional(),
    factories: z.array(z.string().min(1)).optional(),
    classFactories: z.array(z.string().min(1)).optional(),
  })
  .strict();

const configBaseSchema = z
  .object({
    $schema: z.string().optional(),
    namespace: z
      .string()
      .regex(
        /^[A-Z][A-Z0-9]{1,9}$/,
        "namespace must be 2-10 uppercase letters or digits, starting with a letter (e.g. APP)",
      )
      .default("APP"),
    include: z
      .array(
        z
          .string()
          .min(1)
          .refine(isProjectRelative, "include patterns must stay inside the project (no absolute paths or ..)"),
      )
      .min(1)
      .default(["**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"]),
    exclude: z.array(z.string().min(1)).default([]),
    registry: z
      .string()
      .min(1)
      .refine(isProjectRelative, "registry must be a relative path inside the project (no absolute paths or ..)")
      .default(".callsign/errors.json"),
    /** Skip files ignored by .gitignore (root and nested) and .git/info/exclude. */
    gitignore: z.boolean().default(true),
    /**
     * Where path aliases (`compilerOptions.paths`, `baseUrl`) come from: a tsconfig file,
     * or false to not follow aliases. Default: each file's nearest tsconfig.json or jsconfig.json.
     */
    tsconfig: z
      .union([
        z.string().min(1).refine(isProjectRelative, "tsconfig must be a relative path inside the project"),
        z.literal(false),
      ])
      .optional(),
    /** Error classes, factories and class factories exported by packages, added to the built-in list. */
    packageErrors: z.record(z.string().min(1), packageErrorEntrySchema).default({}),
    /**
     * Languages other than JavaScript: exception classes (by name, per language id) that Callsign
     * cannot see declared in the project, such as ones from a library, to treat as exception
     * classes. `{ "python": ["HTTPError"], "ruby": ["ActiveRecord::RecordNotFound"] }`.
     */
    errorClasses: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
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
    exposure: z.enum(EXPOSURE_LEVELS).default("report"),
    /** Older spelling of `"enforcement": "strict"`. */
    strict: z.boolean().optional(),
    /** Where `callsign baseline` records existing ambiguous locations. */
    baseline: z
      .string()
      .min(1)
      .refine(isProjectRelative, "baseline must be a relative path inside the project (no absolute paths or ..)")
      .default(".callsign/baseline.json"),
  })
  .strict();

export const CONFIG_KEYS: readonly string[] = Object.keys(configBaseSchema.shape);
export const PACKAGE_ERROR_KEYS: readonly string[] = Object.keys(packageErrorEntrySchema.shape);

export const configSchema = configBaseSchema
  .superRefine((c, ctx) => {
    if (c.strict === true && c.enforcement !== undefined && c.enforcement !== "strict") {
      ctx.addIssue({
        code: "custom",
        path: ["strict"],
        message: `"strict": true conflicts with "enforcement": "${c.enforcement}"; remove "strict"`,
      });
    }
    if (c.strict === false && c.enforcement === "strict") {
      ctx.addIssue({
        code: "custom",
        path: ["strict"],
        message: `"strict": false conflicts with "enforcement": "strict"; remove "strict"`,
      });
    }
  })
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
  const parsed = configSchema.safeParse(raw);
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
    exclude: [...DEFAULT_EXCLUDE, ...parsed.data.exclude],
  };
}

export function writeDefaultConfig(
  root: string,
  namespace: string,
  layout?: { include: string[]; exclude: string[] },
): void {
  const path = resolveInside(root, CONFIG_FILE, CONFIG_FILE);
  const parsed = configSchema.safeParse({ namespace });
  if (!parsed.success) {
    throw new ConfigError(
      "Invalid namespace",
      parsed.error.issues.map((i) => i.message),
    );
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
