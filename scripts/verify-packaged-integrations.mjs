#!/usr/bin/env node
// Exercises the framework adapters, the observability helpers and monorepo support against the
// packaged release, not the source tree: Callsign is installed from the release tarballs into clean
// projects, next to the real Express, Hono and Fastify, and the checks run against what a user gets.
//
// What it proves:
//   - Express, Hono, Fastify and Next.js route handlers answer with an RFC 9457 problem response
//     that carries the code `generate` assigned (the same one `inspect` resolves), and a fresh
//     incident id; an unregistered error carries no code;
//   - every `@callsign/runtime/*` entry point loads both as ESM and as CommonJS;
//   - the Sentry, OpenTelemetry and Pino helpers put `callsign.code` and `callsign.incident_id` where each tool reads them;
//   - `doctor` sees the adapters and helpers as wired;
//   - a two-package monorepo (own namespaces, own registries) generates, checks, inspects and
//     manifests independently, and a problem in one package is named by `workspace`.
//
// Next.js itself is built and driven end to end by verify-tarball-install.mjs (the example app);
// this script covers the handlers the runtime ships for it without needing a Next build.
//
// Usage: node scripts/verify-packaged-integrations.mjs [<dir with callsign-*.tgz>]   (default: release/)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const releaseDir = resolve(process.argv[2] ?? join(repo, "release"));
const version = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version;
const tarballs = [`callsign-runtime-${version}.tgz`, `callsign-cli-${version}.tgz`].map((f) => join(releaseDir, f));
for (const t of tarballs) if (!existsSync(t)) fail(`${t} not found. Run \`pnpm pack:release\` first.`);

// Real frameworks, from the npm registry, at the majors the adapters are tested against.
const FRAMEWORKS = ["express@5", "hono@4", "fastify@5"];

const SOURCE = {
  "src/errors.js": `export class OrderError extends Error {}

export function findOrder(id) {
  throw new OrderError(\`Order \${id} not found\`);
}

export function charge() {
  throw new Error("card declined");
}
`,
  "src/express-app.js": `import express from "express";
import { callsignErrorHandler } from "@callsign/runtime/express";
import { charge, findOrder } from "./errors.js";

export function build() {
  const app = express();
  app.get("/order", () => findOrder("42"));
  app.get("/charge", () => charge());
  app.use(callsignErrorHandler({ onError: () => {} }));
  return app;
}
`,
  "src/hono-app.js": `import { Hono } from "hono";
import { callsignErrorHandler } from "@callsign/runtime/hono";
import { charge, findOrder } from "./errors.js";

export function build() {
  const app = new Hono();
  app.get("/order", () => findOrder("42"));
  app.get("/charge", () => charge());
  app.onError(callsignErrorHandler({ onError: () => {} }));
  return app;
}
`,
  "src/fastify-app.js": `import Fastify from "fastify";
import { callsignErrorHandler } from "@callsign/runtime/fastify";
import { charge, findOrder } from "./errors.js";

export function build() {
  const app = Fastify();
  app.get("/order", () => findOrder("42"));
  app.get("/charge", () => charge());
  app.setErrorHandler(callsignErrorHandler({ onError: () => {} }));
  return app;
}
`,
  "src/next-routes.js": `import { createOnRequestError, exposeErrorCode, parseErrorDigest, withCallsign } from "@callsign/runtime/next";
import { findOrder } from "./errors.js";

export const GET = withCallsign(() => findOrder("42"), { onError: () => {} });
export const onRequestError = createOnRequestError((entry) => globalThis.__nextLog?.push(entry));
export { exposeErrorCode, parseErrorDigest };
`,
  "src/monitoring.js": `import { errorAttributes, pinoLogFormatter, recordSpanError, sentryIntegration } from "@callsign/runtime/observability";
export { errorAttributes, pinoLogFormatter, recordSpanError, sentryIntegration };
`,
};

// Runs inside the installed project (so it resolves the installed packages), once per module system.
const EXERCISE = `import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { findErrorCode, findIncidentId } from "@callsign/runtime";
import { findOrder, charge } from "./src/errors.js";
import { build as express } from "./src/express-app.js";
import { build as hono } from "./src/hono-app.js";
import { build as fastify } from "./src/fastify-app.js";
import * as next from "./src/next-routes.js";
import * as monitoring from "./src/monitoring.js";

const registry = JSON.parse((await import("node:fs")).readFileSync(".callsign/errors.json", "utf8")).errors;
const orderCode = Object.keys(registry).find((c) => registry[c].symbol === "findOrder");
const chargeCode = Object.keys(registry).find((c) => registry[c].symbol === "charge");
assert.ok(orderCode && chargeCode, "generate registered both errors");

const results = {};
function problem(name, status, contentType, body, code) {
  assert.equal(status, 500, name + " status");
  assert.match(contentType, /^application\\/problem\\+json/, name + " content type");
  const p = typeof body === "string" ? JSON.parse(body) : body;
  assert.equal(p.status, 500, name + " body status");
  assert.equal(p.code, code, name + " code");
  assert.match(p.incidentId, /^[0-9A-Z]{20}$/, name + " incident id");
  return p;
}

// Express (real server)
{
  const server = express().listen(0);
  const base = "http://127.0.0.1:" + server.address().port;
  const a = await fetch(base + "/order");
  const pa = problem("express order", a.status, a.headers.get("content-type"), await a.text(), orderCode);
  const b = await fetch(base + "/charge");
  problem("express charge", b.status, b.headers.get("content-type"), await b.text(), chargeCode);
  const c = await fetch(base + "/order");
  assert.notEqual((await c.json()).incidentId, pa.incidentId, "each express failure has its own incident id");
  server.close();
  results.express = true;
}

// Hono (in process)
{
  const app = hono();
  for (const [path, code] of [["/order", orderCode], ["/charge", chargeCode]]) {
    const r = await app.request(path);
    problem("hono " + path, r.status, r.headers.get("content-type"), await r.text(), code);
  }
  results.hono = true;
}

// Fastify (inject)
{
  const app = fastify();
  for (const [url, code] of [["/order", orderCode], ["/charge", chargeCode]]) {
    const r = await app.inject({ method: "GET", url });
    problem("fastify " + url, r.statusCode, r.headers["content-type"], r.body, code);
  }
  results.fastify = true;
  await app.close();
}

// Next.js route handler, digest and instrumentation hook
{
  const r = await next.GET(new Request("http://localhost/api/order"));
  const p = problem("next", r.status, r.headers.get("content-type"), await r.text(), orderCode);
  assert.equal(p.instance, "/api/order");
  let err;
  try { findOrder("1"); } catch (e) { err = next.exposeErrorCode(e); }
  assert.equal(next.parseErrorDigest(err.digest).code, orderCode, "digest carries the code");
  globalThis.__nextLog = [];
  next.onRequestError(err, { path: "/api/order", method: "GET" }, { routeType: "route" });
  assert.equal(globalThis.__nextLog[0].code, orderCode);
  results.next = true;
}

// Observability helpers
{
  let err;
  try { findOrder("1"); } catch (e) { err = e; }
  assert.equal(findErrorCode(err), orderCode);
  const incidentId = findIncidentId(err);
  assert.match(incidentId, /^[0-9A-Z]{20}$/, "next identify attaches an incident id");
  const sentry = monitoring.sentryIntegration({ groupByCode: true });
  const event = sentry.processEvent({ tags: { release: "1" } }, { originalException: err });
  assert.equal(event.tags["callsign.code"], orderCode, "sentry tag");
  assert.equal(event.tags["callsign.incident_id"], incidentId, "sentry incident id tag");
  assert.deepEqual(event.fingerprint, ["callsign", orderCode], "sentry grouping");
  const untouched = sentry.processEvent({}, { originalException: new Error("plain") });
  assert.equal(untouched.tags, undefined, "an unregistered error is left alone");

  const calls = [];
  const span = { setAttribute: (k, v) => calls.push(["attr", k, v]), recordException: () => calls.push(["exception"]), setStatus: (s) => calls.push(["status", s.code]) };
  assert.equal(monitoring.recordSpanError(span, err), orderCode);
  assert.deepEqual(calls, [["attr", "callsign.code", orderCode], ["attr", "callsign.incident_id", incidentId], ["exception"], ["status", 2]], "otel span");

  assert.deepEqual(monitoring.pinoLogFormatter()({ msg: "x", err }), { msg: "x", err, "callsign.code": orderCode, "callsign.incident_id": incidentId }, "pino field");
  assert.deepEqual(monitoring.errorAttributes(err), { "callsign.code": orderCode, "callsign.incident_id": incidentId }, "posthog / generic attribute");
  results.observability = true;
}

// The same entry points load from CommonJS.
{
  const require = createRequire(import.meta.url);
  for (const m of ["", "/http", "/next", "/express", "/hono", "/fastify", "/observability"]) {
    const mod = require("@callsign/runtime" + m);
    assert.ok(Object.keys(mod).length > 0, "require(@callsign/runtime" + m + ") exports something");
  }
  results.commonjs = true;
}

console.log(JSON.stringify(results));
`;

const work = mkdtempSync(join(tmpdir(), "callsign-integrations-"));
let ok = false;
try {
  // ------------------------------------------------------------------ one app with every adapter
  const app = join(work, "app");
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify({ name: "adapters-app", version: "1.0.0", private: true, type: "module" }, null, 2),
  );
  for (const [file, text] of Object.entries(SOURCE)) writeFileSync(join(app, file), text);
  writeFileSync(join(app, "exercise.mjs"), EXERCISE);

  step("install the release tarballs and the real frameworks");
  sh(app, "npm", ["install", "--no-audit", "--no-fund", tarballs[0], ...FRAMEWORKS]);
  sh(app, "npm", ["install", "--no-audit", "--no-fund", "--save-dev", tarballs[1]]);
  // Monitoring SDK dependencies the project would have, so doctor looks for their helpers.
  const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  pkg.dependencies = { ...pkg.dependencies, "@sentry/node": "*", pino: "*", next: "*" };
  writeFileSync(join(app, "package.json"), JSON.stringify(pkg, null, 2));
  const bin = join(app, "node_modules/@callsign/cli/dist/bin.js");
  const cs = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };

  step("generate registers the errors");
  eq(cs(app, "init", "--namespace", "SHOP", "--json").json().ok, true, "init ok");
  const gen = cs(app, "generate", "--json");
  eq(gen.code, 0, "generate exits 0");
  eq(gen.json().assigned.length, 2, "two errors registered (the OrderError and the Error)");
  eq(cs(app, "check", "--json").code, 0, "check passes");
  const orderCode = gen.json().assigned.find((a) => a.symbol === "findOrder").code;
  eq(
    cs(app, "inspect", orderCode, "--json").json().messagePattern,
    "Order ${…} not found",
    "inspect gives the template's pattern",
  );

  step(
    "every adapter returns the registered code (Express, Hono, Fastify, Next.js) and the observability helpers tag it",
  );
  const run = spawnSync(process.execPath, ["exercise.mjs"], { cwd: app, encoding: "utf8" });
  if (run.status !== 0) fail(`adapter exercise failed:\n${run.stdout}\n${run.stderr}`);
  const results = JSON.parse(run.stdout.trim().split("\n").pop());
  for (const k of ["express", "hono", "fastify", "next", "observability", "commonjs"])
    eq(results[k], true, `${k} exercised`);

  step("doctor sees the adapters and helpers as wired");
  const doctor = cs(app, "doctor", "--json").json();
  const byId = Object.fromEntries(doctor.checks.map((c) => [c.id, c]));
  eq(byId.framework.status, "pass", `framework check passes (${byId.framework.message})`);
  eq(byId.monitoring.status, "pass", `monitoring check passes (${byId.monitoring.message})`);
  for (const c of doctor.checks) {
    for (const text of [c.fix?.instructions ?? "", c.fix?.docs ?? ""]) {
      if (/\bdocs\/[a-z-]+\.md/.test(text) && !text.startsWith("https://"))
        fail(`doctor fix for ${c.id} points at a repository path: ${text.slice(0, 120)}`);
    }
  }

  // ------------------------------------------------------------------ a monorepo
  step("monorepo: independent namespaces, registries and manifests");
  const mono = join(work, "mono");
  for (const [name, ns] of [
    ["api", "API"],
    ["web", "WEB"],
  ]) {
    mkdirSync(join(mono, "packages", name, "src"), { recursive: true });
    writeFileSync(
      join(mono, "packages", name, "package.json"),
      JSON.stringify({ name, version: "1.0.0", type: "module" }),
    );
    writeFileSync(join(mono, "packages", name, "callsign.config.json"), JSON.stringify({ namespace: ns }));
    writeFileSync(
      join(mono, "packages", name, "src/index.js"),
      `export function ${name}() {\n  throw new Error("${name} failed");\n}\n`,
    );
  }
  writeFileSync(
    join(mono, "package.json"),
    JSON.stringify({ name: "mono", private: true, type: "module", workspaces: ["packages/*"] }),
  );
  sh(mono, "npm", ["install", "--no-audit", "--no-fund", "--save-dev", tarballs[1]]);
  const monoBin = join(mono, "node_modules/@callsign/cli/dist/bin.js");
  const ms = (...args) => {
    const r = spawnSync(process.execPath, [monoBin, ...args], { cwd: mono, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr, json: () => JSON.parse(r.stdout) };
  };
  eq(ms("check", "--json").code, 1, "check at the root fails before generate");
  const issueWorkspaces = ms("check", "--json")
    .json()
    .issues.map((i) => i.workspace)
    .sort();
  eq(issueWorkspaces.join(","), "packages/api,packages/web", "each issue names its workspace");
  eq(ms("generate", "--json").code, 0, "generate at the root fixes every package");
  eq(ms("check", "--json").code, 0, "check passes at the root");
  const apiCode = Object.keys(
    JSON.parse(readFileSync(join(mono, "packages/api/.callsign/errors.json"), "utf8")).errors,
  )[0];
  const webCode = Object.keys(
    JSON.parse(readFileSync(join(mono, "packages/web/.callsign/errors.json"), "utf8")).errors,
  )[0];
  eq(apiCode.startsWith("API-") && webCode.startsWith("WEB-"), true, "each package has its own namespace");
  eq(
    ms("inspect", webCode, "--json").json().workspace,
    "packages/web",
    "inspect at the root finds the project by namespace",
  );
  eq(ms("inspect", apiCode, "--json").json().source.file, "src/index.js", "inspect resolves inside the project");

  // Break one package: the other is unaffected, and --cwd narrows to a single package.
  writeFileSync(
    join(mono, "packages/web/src/index.js"),
    `export function web() {\n  throw new Error("web failed differently");\n}\n`,
  );
  const broken = ms("check", "--json");
  eq(broken.code, 1, "check fails when one package is out of date");
  eq(
    broken.json().issues.every((i) => i.workspace === "packages/web"),
    true,
    "only the changed package is named",
  );
  const apiOnly = spawnSync(process.execPath, [monoBin, "check", "--json", "--cwd", join(mono, "packages/api")], {
    cwd: mono,
    encoding: "utf8",
  });
  eq(apiOnly.status, 0, "--cwd on the untouched package passes");
  eq(ms("generate", "--json").code, 0, "generate repairs it");
  const manifest = spawnSync(
    process.execPath,
    [monoBin, "manifest", "--release", "1.0.0", "--json", "--cwd", join(mono, "packages/api")],
    { cwd: mono, encoding: "utf8" },
  );
  eq(manifest.status, 0, "manifest runs in one package");
  const manifestBody = JSON.parse(manifest.stdout);
  eq(manifestBody.ok, true, "manifest --json reports ok");
  eq(manifestBody.command, "manifest", "manifest --json names its command");
  eq(
    Object.keys(manifestBody.manifest.errors).every((c) => c.startsWith("API-")),
    true,
    "the manifest holds only that package's codes",
  );

  ok = true;
  console.log(
    `[integrations] OK: packaged Callsign ${version} works with Express, Hono, Fastify, Next.js, the observability helpers and a monorepo.`,
  );
} finally {
  if (ok) rmSync(work, { recursive: true, force: true });
  else console.error(`[integrations] Work directory kept at ${work}`);
}

function sh(cwd, cmd, argv) {
  execFileSync(cmd, argv, {
    cwd,
    stdio: ["ignore", "inherit", "inherit"],
    shell: process.platform === "win32" && cmd === "npm",
  });
}
function step(msg) {
  console.log(`[integrations] ${msg}`);
}
function eq(actual, expected, what) {
  if (actual !== expected) fail(`${what}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
}
function fail(msg) {
  throw new Error(`[integrations] FAIL: ${msg}`);
}
