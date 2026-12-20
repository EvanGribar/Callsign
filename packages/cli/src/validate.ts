/**
 * Small, zero-dependency JSON validation helpers for Callsign's file formats
 * (config, registry, manifest, baseline). Emits `{ path, message }` issues
 * compatible with `formatIssues` in `util.ts`.
 */

export interface ValidationIssue {
  path: PropertyKey[];
  message: string;
  code?: string;
  keys?: string[];
}

export type ValidationResult<T> =
  | { ok: true; data: T }
  | { ok: false; issues: ValidationIssue[] };

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/**
 * Reject any own key not in `allowed`, including an own `"__proto__"` key
 * produced by `JSON.parse`.
 */
export function checkStrictKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: PropertyKey[],
  issues: ValidationIssue[],
): void {
  const unknownKeys: string[] = [];
  let protoReported = false;
  for (const key of Object.keys(obj)) {
    if (key === "__proto__") {
      unknownKeys.push("__proto__");
      protoReported = true;
    } else if (!allowed.has(key)) {
      unknownKeys.push(key);
    }
  }
  if (!protoReported && hasOwn(obj, "__proto__")) {
    unknownKeys.push("__proto__");
  }
  if (unknownKeys.length > 0) {
    const label = unknownKeys.length === 1 ? "Unrecognized key" : "Unrecognized keys";
    issues.push({
      path,
      code: "unrecognized_keys",
      keys: unknownKeys,
      message: `${label}: ${unknownKeys.map((k) => JSON.stringify(k)).join(", ")}`,
    });
  }
}

export interface StringOptions {
  minLength?: number;
  pattern?: RegExp;
  patternMessage?: string;
  refine?: (value: string) => boolean;
  refineMessage?: string;
}

export function expectString(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
  opts: StringOptions = {},
): string | undefined {
  if (typeof value !== "string") {
    issues.push({ path, message: "expected string" });
    return undefined;
  }
  if (opts.minLength !== undefined && value.length < opts.minLength) {
    issues.push({ path, message: `must be at least ${opts.minLength} character(s)` });
    return undefined;
  }
  if (opts.pattern !== undefined && !opts.pattern.test(value)) {
    issues.push({ path, message: opts.patternMessage ?? `must match ${opts.pattern}` });
    return undefined;
  }
  if (opts.refine !== undefined && !opts.refine(value)) {
    issues.push({ path, message: opts.refineMessage ?? "invalid value" });
    return undefined;
  }
  return value;
}

export function expectNullableString(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
): string | null | undefined {
  if (value === null) return null;
  if (typeof value === "string") return value;
  issues.push({ path, message: "expected string or null" });
  return undefined;
}

export function expectBoolean(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
): boolean | undefined {
  if (typeof value !== "boolean") {
    issues.push({ path, message: "expected boolean" });
    return undefined;
  }
  return value;
}

export function expectPositiveInt(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
): number | undefined {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    issues.push({ path, message: "expected a positive integer" });
    return undefined;
  }
  return value;
}

export function expectEnum<const T extends readonly (string | number | boolean)[]>(
  value: unknown,
  allowed: T,
  path: PropertyKey[],
  issues: ValidationIssue[],
): T[number] | undefined {
  if ((allowed as readonly unknown[]).includes(value)) {
    return value as T[number];
  }
  issues.push({
    path,
    message: `expected ${allowed.map((v) => JSON.stringify(v)).join(" | ")}`,
  });
  return undefined;
}

export function expectArray<T>(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
  itemValidator: (item: unknown, itemPath: PropertyKey[], issues: ValidationIssue[]) => T | undefined,
  opts: { minLength?: number } = {},
): T[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, message: "expected array" });
    return undefined;
  }
  if (opts.minLength !== undefined && value.length < opts.minLength) {
    issues.push({ path, message: `must contain at least ${opts.minLength} item(s)` });
    return undefined;
  }
  const out: T[] = [];
  for (let i = 0; i < value.length; i++) {
    const parsed = itemValidator(value[i], [...path, i], issues);
    if (parsed !== undefined) out.push(parsed);
  }
  return out;
}

export function expectRecord<T>(
  value: unknown,
  path: PropertyKey[],
  issues: ValidationIssue[],
  keyValidator: (key: string, keyPath: PropertyKey[], issues: ValidationIssue[]) => boolean,
  valueValidator: (val: unknown, valPath: PropertyKey[], issues: ValidationIssue[]) => T | undefined,
): Record<string, T> | undefined {
  if (!isPlainObject(value)) {
    issues.push({ path, message: "expected object" });
    return undefined;
  }
  const out: Record<string, T> = {};
  const keys = Object.keys(value);
  let protoChecked = false;
  for (const key of keys) {
    const keyPath = [...path, key];
    if (key === "__proto__") {
      protoChecked = true;
      const before = issues.length;
      if (keyValidator(key, keyPath, issues) || issues.length === before) {
        issues.push({ path: keyPath, message: 'forbidden key "__proto__"' });
      }
      continue;
    }
    if (!keyValidator(key, keyPath, issues)) continue;
    const parsed = valueValidator(value[key], keyPath, issues);
    if (parsed !== undefined) out[key] = parsed;
  }
  if (!protoChecked && hasOwn(value, "__proto__")) {
    const keyPath = [...path, "__proto__"];
    const before = issues.length;
    if (keyValidator("__proto__", keyPath, issues) || issues.length === before) {
      issues.push({ path: keyPath, message: 'forbidden key "__proto__"' });
    }
  }
  return out;
}
