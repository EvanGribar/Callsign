// Shared by scripts/compat-capture.mjs (records what a release does) and
// packages/cli/test/compat.test.ts (checks the current build against those records).
//
// What is recorded for each release, under compat/releases/<version>/:
//   project/        a small project exactly as that release's CLI left it: callsign.config.json,
//                   the registry (schemaVersion 1, throw-only), a baseline (if the release has
//                   one), a release manifest, and the source files. The current CLI must read all
//                   of it.
//   project-v2/     an annotated project with failure annotations (schemaVersion 2 registry and
//                   manifest) and a catch-block failure candidate, for releases that support them.
//   shapes.json     the "shape" of every `--json` result of that release: each key path and the
//                   JSON types seen there. The current CLI must still print every path, with no
//                   type it did not print before.
//   runtime.json    the exports of every @callsign-dev/runtime subpath and what kind of value each is.
//                   The current runtime must still have all of them.
import { execFile, execFileSync } from "node:child_process";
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

export const V2_FAILURE_SOURCE = {
  "src/failures.ts": `export async function syncCart(fetchFn: () => Promise<void>) {
  try {
    await fetchFn();
  } catch (err) {
    // callsign:failure[user-facing] Cart sync failed
    return { error: "Could not sync cart" };
  }
}

export async function flushMetrics(sendFn: () => Promise<void>) {
  try {
    await sendFn();
  } catch (err) {
    // callsign:failure[internal] Metrics flush failed
    console.error("metrics flush failed", err);
  }
}

export async function loadRecommendations(loadFn: () => Promise<string[]>) {
  try {
    return await loadFn();
  } catch (err) {
    console.error("recommendations failed", err);
    return [];
  }
}
`,
};

function writeFiles(dir, files) {
  mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
}

function recordShape(shapes, bin, dir, name, args, expectCodes = [0, 1]) {
  const r = runCli(bin, dir, args);
  if (r.json && expectCodes.includes(r.code) && r.json.command === name.split(":")[0].split(".")[0]) {
    merge((shapes[name] ??= {}), shapeOf(r.json));
  }
  return r;
}

/**
 * Drive the schemaVersion 2 scenario with failure annotations and a catch-block failure candidate
 * in a fresh project at `dir`. Leaves `dir` with a schemaVersion 2 registry and release manifest
 * and returns the recorded JSON shapes for `exposure` and `annotate`.
 */
export function runV2Scenario(bin, dir) {
  writeFiles(dir, { ...SOURCE, ...V2_FAILURE_SOURCE });
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  const shapes = {};
  runCli(bin, dir, ["generate", "--json"]);
  runCli(bin, dir, ["manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json", "--json"]);
  recordShape(shapes, bin, dir, "exposure", ["exposure", "--json"]);
  recordShape(shapes, bin, dir, "annotate.plan", ["annotate", "--plan", "--json"]);
  const planPath = join(dir, ".callsign/annotation-plan.json");
  if (existsSync(planPath)) {
    const plan = JSON.parse(readFileSync(planPath, "utf8"));
    if (Array.isArray(plan.entries) && plan.entries.length > 0) {
      plan.entries[0].decision = "accept";
      writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
    }
    recordShape(shapes, bin, dir, "annotate.apply", ["annotate", "--apply", "--json"]);
    rmSync(planPath, { force: true });
  }
  return shapes;
}

async function recordShapeAsync(shapes, bin, dir, name, args, expectCodes = [0, 1]) {
  const r = await runCliAsync(bin, dir, args);
  if (r.json && expectCodes.includes(r.code) && r.json.command === name.split(":")[0].split(".")[0]) {
    merge((shapes[name] ??= {}), shapeOf(r.json));
  }
  return r;
}

/** Async variant of runV2Scenario. */
export async function runV2ScenarioAsync(bin, dir) {
  writeFiles(dir, { ...SOURCE, ...V2_FAILURE_SOURCE });
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  const shapes = {};
  await runCliAsync(bin, dir, ["generate", "--json"]);
  await runCliAsync(bin, dir, ["manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json", "--json"]);
  await recordShapeAsync(shapes, bin, dir, "exposure", ["exposure", "--json"]);
  await recordShapeAsync(shapes, bin, dir, "annotate.plan", ["annotate", "--plan", "--json"]);
  const planPath = join(dir, ".callsign/annotation-plan.json");
  if (existsSync(planPath)) {
    const plan = JSON.parse(readFileSync(planPath, "utf8"));
    if (Array.isArray(plan.entries) && plan.entries.length > 0) {
      plan.entries[0].decision = "accept";
      writeFileSync(planPath, JSON.stringify(plan, null, 2) + "\n");
    }
    await recordShapeAsync(shapes, bin, dir, "annotate.apply", ["annotate", "--apply", "--json"]);
    rmSync(planPath, { force: true });
  }
  return shapes;
}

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
    out = execFileSync(process.execPath, [bin, "--cwd", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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

/** Async variant of runCli for tests that run many CLI invocations concurrently. */
export function runCliAsync(bin, cwd, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [bin, "--cwd", cwd, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
      const out = stdout ?? "";
      const err = stderr ?? "";
      let json = null;
      try {
        json = JSON.parse(out);
      } catch {}
      resolve({ code, out, err, json });
    });
  });
}

/** The JSON types at every key path. Objects keyed by identifiers collapse to `{code}`. */
export function shapeOf(value, path = "$", out = {}) {
  const add = (p, t) => ((out[p] ??= []).includes(t) ? 0 : out[p].push(t));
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
export function runScenario(bin, dir, options = {}) {
  writeFiles(dir, SOURCE);
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  const shapes = {};
  const record = (name, args, expectCodes = [0, 1]) => recordShape(shapes, bin, dir, name, args, expectCodes);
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
  record("context", ["context", first, "--json"]);
  record("context.release", ["context", first, "--release", "callsign-manifest-1.0.0.json", "--json"]);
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

  // Stateful commands and the schemaVersion 2 scenario run in isolated temp directories so
  // the primary `project/` fixture stays at schemaVersion 1 with zero failure annotations.
  const isolated = tempDir("scenario-isolated");
  try {
    const initDir = join(isolated, "init");
    writeFiles(initDir, SOURCE);
    recordShape(shapes, bin, initDir, "init", ["init", "--json"]);

    const setupDir = join(isolated, "setup");
    writeFiles(setupDir, SOURCE);
    recordShape(shapes, bin, setupDir, "setup", ["setup", "--ci", "none", "--no-agents", "--json"]);

    const recoverDir = join(isolated, "recover");
    writeFiles(recoverDir, SOURCE);
    writeFileSync(join(recoverDir, "callsign.config.json"), JSON.stringify(CONFIG));
    runCli(bin, recoverDir, ["generate"]);
    execFileSync("git", ["init", "-q"], { cwd: recoverDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "compat@example.com"], { cwd: recoverDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Callsign Compat"], { cwd: recoverDir, stdio: "ignore" });
    execFileSync("git", ["add", "-A"], { cwd: recoverDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "--no-verify", "--no-gpg-sign", "-m", "initial"], { cwd: recoverDir, stdio: "ignore" });
    recordShape(shapes, bin, recoverDir, "recover", ["recover", "--dry-run", "--json"]);

    const ejectDir = join(isolated, "eject");
    writeFiles(ejectDir, SOURCE);
    writeFileSync(join(ejectDir, "callsign.config.json"), JSON.stringify(CONFIG));
    runCli(bin, ejectDir, ["generate"]);
    recordShape(shapes, bin, ejectDir, "eject.dry-run", ["eject", "--dry-run", "--json"]);
    recordShape(shapes, bin, ejectDir, "eject", ["eject", "--json"]);

    const v2Dir = options.v2Dir ?? join(isolated, "project-v2");
    const v2Shapes = runV2Scenario(bin, v2Dir);
    for (const [name, shape] of Object.entries(v2Shapes)) {
      merge((shapes[name] ??= {}), shape);
    }
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
  return shapes;
}

async function runMainScenarioAsync(bin, dir) {
  writeFiles(dir, SOURCE);
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  const shapes = {};
  const record = (name, args, expectCodes = [0, 1]) => recordShapeAsync(shapes, bin, dir, name, args, expectCodes);
  const recordAll = async (entries) => {
    const parts = await Promise.all(
      entries.map(async ([name, args, expectCodes]) => {
        const part = {};
        await recordShapeAsync(part, bin, dir, name, args, expectCodes);
        return part;
      }),
    );
    for (const part of parts) for (const [name, shape] of Object.entries(part)) merge((shapes[name] ??= {}), shape);
  };
  await recordAll([
    ["scan", ["scan", "--json"]],
    ["generate.dry-run", ["generate", "--dry-run", "--json"]],
    ["check.failing", ["check", "--json"]],
  ]);
  await record("generate", ["generate", "--json"]);
  const reg = JSON.parse(readFileSync(join(dir, ".callsign/errors.json"), "utf8"));
  const first = pickCode(reg);
  await recordAll([
    ["manifest", ["manifest", "--release", "1.0.0", "--out", "callsign-manifest-1.0.0.json", "--json"]],
    ["baseline", ["baseline", "--json"]],
  ]);
  await recordAll([
    ["check", ["check", "--json"]],
    ["list", ["list", "--json"]],
    ["inspect", ["inspect", first, "--json"]],
    ["context", ["context", first, "--json"]],
    ["context.release", ["context", first, "--release", "callsign-manifest-1.0.0.json", "--json"]],
    ["check.baseline", ["check", "--baseline", "--json"]],
    ["doctor", ["doctor", "--json"]],
  ]);
  // A new error site: registry and source drift apart, then diff against the manifest.
  writeFileSync(join(dir, "src/orders.ts"), `export function place() {\n  throw new TypeError("Bad order");\n}\n`);
  await record("check.drift", ["check", "--json"]);
  await record("generate.after-change", ["generate", "--json"]);
  await recordAll([
    ["diff", ["diff", "callsign-manifest-1.0.0.json", "current", "--json"]],
    ["diff.markdown", ["diff", "callsign-manifest-1.0.0.json", "current", "--markdown"]],
    ["inspect.manifest", ["inspect", first, "--manifest", "callsign-manifest-1.0.0.json", "--json"]],
    ["inspect.unknown", ["inspect", "APP-00000000", "--json"], [0, 1, 2]],
  ]);
  // Remove the new file again so the project on disk matches the recorded manifest's sources.
  rmSync(join(dir, "src/orders.ts"));
  await runCliAsync(bin, dir, ["generate"]);
  return shapes;
}

async function runInitAsync(bin, dir) {
  writeFiles(dir, SOURCE);
  const shapes = {};
  await recordShapeAsync(shapes, bin, dir, "init", ["init", "--json"]);
  return shapes;
}

async function runSetupAsync(bin, dir) {
  writeFiles(dir, SOURCE);
  const shapes = {};
  await recordShapeAsync(shapes, bin, dir, "setup", ["setup", "--ci", "none", "--no-agents", "--json"]);
  return shapes;
}

async function runRecoverAsync(bin, dir) {
  writeFiles(dir, SOURCE);
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  await runCliAsync(bin, dir, ["generate"]);
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "compat@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Callsign Compat"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["add", "-A"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "--no-verify", "--no-gpg-sign", "-m", "initial"], { cwd: dir, stdio: "ignore" });
  const shapes = {};
  await recordShapeAsync(shapes, bin, dir, "recover", ["recover", "--dry-run", "--json"]);
  return shapes;
}

async function runEjectAsync(bin, dir) {
  writeFiles(dir, SOURCE);
  writeFileSync(join(dir, "callsign.config.json"), JSON.stringify(CONFIG));
  await runCliAsync(bin, dir, ["generate"]);
  const shapes = {};
  await recordShapeAsync(shapes, bin, dir, "eject.dry-run", ["eject", "--dry-run", "--json"]);
  await recordShapeAsync(shapes, bin, dir, "eject", ["eject", "--json"]);
  return shapes;
}

/** Async variant of runScenario: independent scenarios and read-only commands run concurrently. */
export async function runScenarioAsync(bin, dir, options = {}) {
  const isolated = tempDir("scenario-isolated");
  try {
    const [mainShapes, initShapes, setupShapes, recoverShapes, ejectShapes, v2Shapes] = await Promise.all([
      runMainScenarioAsync(bin, dir),
      runInitAsync(bin, join(isolated, "init")),
      runSetupAsync(bin, join(isolated, "setup")),
      runRecoverAsync(bin, join(isolated, "recover")),
      runEjectAsync(bin, join(isolated, "eject")),
      runV2ScenarioAsync(bin, options.v2Dir ?? join(isolated, "project-v2")),
    ]);
    const shapes = {};
    for (const part of [mainShapes, initShapes, setupShapes, recoverShapes, ejectShapes, v2Shapes]) {
      for (const [name, shape] of Object.entries(part)) merge((shapes[name] ??= {}), shape);
    }
    return shapes;
  } finally {
    rmSync(isolated, { recursive: true, force: true });
  }
}

/** Exports of each runtime subpath, from its package.json "exports" map. */
export async function runtimeSurface(runtimeDir) {
  const pkg = JSON.parse(readFileSync(join(runtimeDir, "package.json"), "utf8"));
  const out = { subpaths: {} };
  const require = createRequire(join(runtimeDir, "package.json"));
  for (const [sub, target] of Object.entries(pkg.exports)) {
    const esm = target.import?.default ?? target.default ?? target;
    const mod = await import(pathToFileURL(join(runtimeDir, esm)).href);
    const names = Object.fromEntries(Object.keys(mod).filter((k) => k !== "default").sort().map((k) => [k, typeof mod[k]]));
    const cjsPath = target.require?.default;
    const cjs = cjsPath ? Object.keys(require(join(runtimeDir, cjsPath))).filter((k) => !k.startsWith("__")).sort() : null;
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
    else for (const t of have) if (!types.includes(t)) problems.push(`${command}: ${path} is now also ${t} (was ${types.join(" | ")})`);
  }
  return problems;
}

export function compareRuntime(then, now) {
  const problems = [];
  for (const [sub, rec] of Object.entries(then.subpaths)) {
    const cur = now.subpaths[sub];
    if (!cur) {
      problems.push(`@callsign-dev/runtime${sub.slice(1) ? "/" + sub.slice(2) : ""} no longer exists`);
      continue;
    }
    for (const [name, kind] of Object.entries(rec.esm)) if (cur.esm[name] !== kind) problems.push(`${sub} export ${name} (${kind}) is ${cur.esm[name] ?? "gone"}`);
    for (const name of rec.cjs ?? []) if (!cur.cjs?.includes(name)) problems.push(`${sub} CommonJS export ${name} is gone`);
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
