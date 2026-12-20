// Shared by scripts/compat-capture.mjs (records what a release does) and
// packages/cli/test/compat.test.ts (checks the current build against those records).
//
// What is recorded for each release, under compat/releases/<version>/:
//   project/        a small project exactly as that release's CLI left it: callsign.config.json,
//                   the registry, a baseline (if the release has one), a release manifest, and the
//                   source files. The current CLI must read all of it.
//   shapes.json     the "shape" of every `--json` result of that release: each key path and the
//                   JSON types seen there. The current CLI must still print every path, with no
//                   type it did not print before.
//   runtime.json    the exports of every @callsign/runtime subpath and what kind of value each is.
//                   The current runtime must still have all of them.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const CODE = /^[A-Z][A-Z0-9]{1,9}-[0-9A-F]{8}$/;

export const SOURCE = {
  "src/payments.ts": `export function charge(amount: number) {
  if (amount <= 0) throw new RangeError("Amount must be positive");
  throw new Error("Payment provider unavailable");
}
`,
  "src/users.ts": `export class UserNotFound extends Error {}
export function findUser(id: string) {
  throw new UserNotFound("No such user: " + id);
}
export function rethrow(fn: () => void) {
  try {
    fn();
  } catch (err) {
    throw err;
  }
}
`,
};
export const CONFIG = { namespace: "APP", include: ["src/**/*.ts"] };

/** A stable choice among random codes: the site in src/payments.ts that throws a plain Error. */
export function pickCode(reg) {
  const hit = Object.entries(reg.errors).find(([, e]) => e.file === "src/payments.ts" && e.kind === "Error");
  return (hit ?? Object.entries(reg.errors)[0])[0];
}

/** Run the CLI at `bin`; returns {code, out, err, json}. json is null unless stdout is JSON. */
export function runCli(bin, cwd, args) {
  let code = 0;
  let out = "";
  let err = "";
  try {
    out = execFileSync(process.execPath, [bin, "--cwd", cwd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    code = e.status ?? 1;
    out = e.stdout?.toString() ?? "";
    err = e.stderr?.toString() ?? "";
  }
  let json = null;
  try {
    json = JSON.parse(out);
  } catch {}
  return { code, out, err, json };
}

/** The JSON types at every key path. Objects keyed by identifiers collapse to `{code}`. */
export function shapeOf(value, path = "$", out = {}) {
  const add = (p, t) => {
    out[p] ??= [];
    if (!out[p].includes(t)) out[p].push(t);
  };
  if (value === null) add(path, "null");
  else if (Array.isArray(value)) {
    add(path, "array");
    for (const item of value) shapeOf(item, `${path}[]`, out);
  } else if (typeof value === "object") {
    add(path, "object");
    const keys = Object.keys(value);
    const dynamic = keys.length > 0 && keys.every((k) => CODE.test(k));
    for (const k of keys) shapeOf(value[k], dynamic ? `${path}.{code}` : `${path}.${k}`, out);
  } else add(path, typeof value);
  for (const p of Object.keys(out)) out[p].sort();
  return out;
}

const merge = (into, shape) => {
  for (const [p, types] of Object.entries(shape)) into[p] = [...new Set([...(into[p] ?? []), ...types])].sort();
};

/**
 * Drive the standard scenario with the CLI at `bin` in a fresh project at `dir` and return the
 * shapes of every JSON result. Commands a release does not have are simply not recorded.
 */
export function runScenario(bin, dir) {
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(SOURCE)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  const shapes = {};
  const record = (name, args, expectCodes = [0, 1]) => {
    const r = runCli(bin, dir, args);
    if (r.json && expectCodes.includes(r.code) && r.json.command === name.split(":")[0].split(".")[0]) {
      shapes[name] ??= {};
      merge(shapes[name], shapeOf(r.json));
    }
    return r;
  };
  record("scan", ["scan", "--json"]);
  record("generate.dry-run", ["generate", "--dry-run", "--json"]);
  record("check.failing", ["check", "--json"]);
  record("generate", ["generate", "--json"]);
  record("check", ["check", "--json"]);
  const reg = JSON.parse(readFileSync(join(dir, ".callsign/errors.json"), "utf8"));
  const first = pickCode(reg);
  record("list", ["list", "--json"]);
  record("inspect", ["inspect", first, "--json"]);
  record("manifest", ["manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json", "--json"]);
  record("baseline", ["baseline", "--json"]);
  record("check.baseline", ["check", "--baseline", "--json"]);
  record("doctor", ["doctor", "--json"]);
  // A new error site: registry and source drift apart, then diff against the manifest.
  writeFileSync(join(dir, "src/orders.ts"), `export function place() {\n  throw new TypeError("Bad order");\n}\n`);
  record("check.drift", ["check", "--json"]);
  record("generate.after-change", ["generate", "--json"]);
  record("diff", ["diff", "callsign-manifest-1.0.0.json", "current", "--json"]);
  record("diff.markdown", ["diff", "callsign-manifest-1.0.0.json", "current", "--markdown"]);
  record("inspect.manifest", ["inspect", first, "--manifest", "callsign-manifest-1.0.0.json", "--json"]);
  record("inspect.unknown", ["inspect", "APP-00000000", "--json"], [0, 1, 2]);
  // Remove the new file again so the project on disk matches the recorded manifest's sources.
  rmSync(join(dir, "src/orders.ts"));
  runCli(bin, dir, ["generate"]);
  return shapes;
}

/** Exports of each runtime subpath, from its package.json "exports" map. */
export async function runtimeSurface(runtimeDir) {
  const pkg = JSON.parse(readFileSync(join(runtimeDir, "package.json"), "utf8"));
  const out = { subpaths: {} };
  const require = createRequire(join(runtimeDir, "package.json"));
  for (const [sub, target] of Object.entries(pkg.exports)) {
    const esm = target.import?.default ?? target.default ?? target;
    const mod = await import(pathToFileURL(join(runtimeDir, esm)).href);
    const names = Object.fromEntries(
      Object.keys(mod)
        .filter((k) => k !== "default")
        .sort()
        .map((k) => [k, typeof mod[k]]),
    );
    const cjsPath = target.require?.default;
    const cjs = cjsPath
      ? Object.keys(require(join(runtimeDir, cjsPath)))
          .filter((k) => !k.startsWith("__"))
          .sort()
      : null;
    out.subpaths[sub] = { esm: names, cjs };
  }
  return out;
}

/** Problems (strings) where `now` lost something `then` had. */
export function compareShapes(command, then, now) {
  const problems = [];
  for (const [path, types] of Object.entries(then)) {
    const have = now[path];
    if (!have) problems.push(`${command}: ${path} is no longer printed`);
    else
      for (const t of have)
        if (!types.includes(t)) problems.push(`${command}: ${path} is now also ${t} (was ${types.join(" | ")})`);
  }
  return problems;
}

export function compareRuntime(then, now) {
  const problems = [];
  for (const [sub, rec] of Object.entries(then.subpaths)) {
    const cur = now.subpaths[sub];
    if (!cur) {
      problems.push(`@callsign/runtime${sub.slice(1) ? "/" + sub.slice(2) : ""} no longer exists`);
      continue;
    }
    for (const [name, kind] of Object.entries(rec.esm))
      if (cur.esm[name] !== kind) problems.push(`${sub} export ${name} (${kind}) is ${cur.esm[name] ?? "gone"}`);
    for (const name of rec.cjs ?? [])
      if (!cur.cjs?.includes(name)) problems.push(`${sub} CommonJS export ${name} is gone`);
  }
  return problems;
}

export function releasesDir(root) {
  return join(root, "compat/releases");
}

export function listReleases(root) {
  const d = releasesDir(root);
  if (!existsSync(d)) return [];
  return readdirSync(d).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export function tempDir(label) {
  return mkdtempSync(join(tmpdir(), `callsign-compat-${label}-`));
}
