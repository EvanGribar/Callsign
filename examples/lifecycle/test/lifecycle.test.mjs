// The whole Callsign lifecycle, end to end, on a realistic app and without any paid service:
//
//   1. install and configure     `callsign setup` on a plain project (config, CI workflow, agent notes)
//   2. persistent identifiers    every error site gets a code, written into source and the registry
//   3. enforcement in CI         what the GitHub Action runs on a pull request: `check --changed`, `diff`
//   4. release manifest          `callsign manifest --release 1.0.0`, kept with the release
//   5. deploy                    the tagged source is exported and started as a separate "production" process
//   6. capture a production error  the app reports to a local Sentry stand-in; the event carries `callsign.code`
//   7. resolve against the deployed version   `inspect <code> --manifest <release>` finds the exact source line
//   8. fix and release an update  the fix moves the line, adds an error, keeps the code; manifest 1.0.1 is deployed,
//                                 the old report still resolves to the old line, and `diff` explains the change
//
// "Deploy" and "Sentry" are simulated locally (a directory per release, a local HTTP sink), so this runs
// anywhere, offline. Callsign itself is the workspace build: run `pnpm build` first (`pnpm lifecycle:e2e` does).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const cliBin = join(repo, "packages/cli/dist/bin.js");
const runtimeDir = join(repo, "packages/runtime");
const CODE = /^STORE-[0-9A-F]{8}$/;

const work = mkdtempSync(join(tmpdir(), "callsign-lifecycle-"));
const app = join(work, "app"); // the developer's checkout
const origin = join(work, "origin.git"); // "GitHub"
const deploys = join(work, "deploys"); // "production hosts", one folder per release

const git = (...args) => execFileSync("git", args, { cwd: app, encoding: "utf8", env: gitEnv, stdio: ["ignore", "pipe", "pipe"] }).trim();
const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" };

/** Run the Callsign CLI in the developer's checkout and parse its JSON (exit 0 or 1; 2 throws). */
function callsign(...args) {
  const r = spawnSync(process.execPath, [cliBin, ...args, "--json"], { cwd: app, encoding: "utf8" });
  assert.ok(r.status === 0 || r.status === 1, `callsign ${args.join(" ")} exited ${r.status}: ${r.stdout}${r.stderr}`);
  return { status: r.status, json: JSON.parse(r.stdout) };
}
const callsignText = (...args) => spawnSync(process.execPath, [cliBin, ...args], { cwd: app, encoding: "utf8" });

function read(file) {
  return readFileSync(join(app, file), "utf8").replace(/\r\n/g, "\n");
}
function write(file, text) {
  writeFileSync(join(app, file), text);
}

// ---- the simulated Sentry: a local HTTP sink that records every event it receives
const events = [];
let sink;
let sinkUrl;

// ---- the simulated deployment: a release exported from its git tag into its own folder, then started
const running = new Map();
async function deploy(version) {
  const dir = join(deploys, version);
  mkdirSync(dir, { recursive: true });
  const tar = join(work, `${version}.tar`);
  git("archive", "-o", tar, `v${version}`);
  execFileSync("tar", ["-xf", tar, "-C", dir]);
  mkdirSync(join(dir, "node_modules/@callsign-dev"), { recursive: true });
  symlinkSync(runtimeDir, join(dir, "node_modules/@callsign-dev/runtime"), process.platform === "win32" ? "junction" : "dir");
  const port = await freePort();
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: dir,
    env: { ...process.env, PORT: String(port), RELEASE: version, SENTRY_DSN: `${sinkUrl}/ingest` },
    stdio: "ignore",
  });
  running.set(version, child);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${url}/orders/1001`)).ok) return url;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`release ${version} did not start`);
}

async function freePort() {
  const { createServer: net } = await import("node:net");
  return new Promise((res) => {
    const srv = net().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
}

const post = (url, path, body) =>
  fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }).then(async (r) => ({
    status: r.status,
    text: await r.text(),
  }));

before(async () => {
  assert.ok(existsSync(cliBin), "build first: pnpm build");
  sink = createServer((request, response) => {
    let body = "";
    request.on("data", (c) => (body += c));
    request.on("end", () => {
      events.push(JSON.parse(body));
      response.writeHead(200).end("{}");
    });
  });
  await new Promise((r) => sink.listen(0, "127.0.0.1", r));
  sinkUrl = `http://127.0.0.1:${sink.address().port}`;
});

after(() => {
  for (const child of running.values()) child.kill();
  sink?.close();
  rmSync(work, { recursive: true, force: true });
});

let paymentCode; // the code of the bug that production will hit
let oldLine; // where that code lives in release 1.0.0
const bugRequest = { amount: 500, card: "4000000000000077" };

describe("Callsign lifecycle", () => {
  test("1. install and configure: `callsign setup` on a plain project", () => {
    mkdirSync(work, { recursive: true });
    cpSync(join(here, "../app"), app, { recursive: true });
    // Install: the project depends on the runtime; the CLI runs from this checkout's build.
    mkdirSync(join(app, "node_modules/@callsign-dev"), { recursive: true });
    symlinkSync(runtimeDir, join(app, "node_modules/@callsign-dev/runtime"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(app, ".gitignore"), "node_modules/\n");

    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    git("init", "-q", "-b", "main");
    // The remote looks like GitHub (setup only adds the CI workflow in a GitHub repository), but
    // git is told to use the local bare repository behind that URL.
    git("remote", "add", "origin", "https://github.com/acme/store-api.git");
    git("config", `url.${origin}.insteadOf`, "https://github.com/acme/store-api.git");
    git("add", "-A");
    git("commit", "-qm", "Store API without error codes");

    const { status, json } = callsign("setup", "--namespace", "STORE");
    assert.equal(status, 0, JSON.stringify(json.steps));
    const steps = Object.fromEntries(json.steps.map((s) => [s.id, s.status]));
    assert.deepEqual(steps, { config: "done", generate: "done", ci: "done", agents: "done" });
    assert.match(read("callsign.config.json"), /"namespace": "STORE"/);
    assert.match(read(".github/workflows/callsign.yml"), /uses: EvanGribar\/Callsign@v\d+\.\d+\.\d+/);
    assert.match(read("AGENTS.md"), /Callsign/);
  });

  test("2. generate persistent identifiers: every error site has a code, in source and in the registry", () => {
    const registry = JSON.parse(read(".callsign/errors.json"));
    const codes = Object.keys(registry.errors);
    assert.equal(codes.length, 6);
    for (const code of codes) assert.match(code, CODE);

    const check = callsign("check");
    assert.equal(check.status, 0);
    const payment = callsign("scan").json.sites.find((s) => s.message === "Payment provider unavailable");
    paymentCode = payment.code;
    assert.match(paymentCode, CODE);
    assert.match(read("src/payments.js"), new RegExp(`identify\\(new Error\\("Payment provider unavailable"\\), "${paymentCode}"\\)`));

    git("add", "-A");
    git("commit", "-qm", "Set up Callsign");
    git("push", "-q", "origin", "main");
    git("fetch", "-q", "origin");
  });

  test("3. enforce in GitHub Actions: a pull request with an unregistered error fails, then passes once identified", () => {
    git("switch", "-q", "-c", "feature/shipping-errors");
    write(
      "src/shipping.js",
      `export function quote(country) {\n  if (country !== "US") {\n    throw new Error("We do not ship there yet");\n  }\n  return 5;\n}\n`,
    );
    git("add", "-A");
    git("commit", "-qm", "Add shipping quotes");

    // What the Action runs on a pull request against main (action/run.mjs): check --changed, then diff.
    const failing = callsign("check", "--changed", "origin/main");
    assert.equal(failing.status, 1, "CI must fail while the new error has no code");
    assert.ok(failing.json.issues.some((i) => i.file === "src/shipping.js"), JSON.stringify(failing.json.issues));

    // The agent (or developer) follows the fix the check printed.
    assert.equal(callsign("generate").status, 0);
    git("add", "-A");
    git("commit", "-qm", "Give the new error a code");
    assert.equal(callsign("check", "--changed", "origin/main").status, 0, "CI passes once the error has a code");

    const summary = callsignText("diff", "origin/main", "--markdown").stdout;
    assert.match(summary, /Added/i);
    assert.match(summary, /We do not ship there yet/);

    git("switch", "-q", "main");
    git("merge", "-q", "--ff-only", "feature/shipping-errors");
    git("push", "-q", "origin", "main");
  });

  test("4. create a release manifest for 1.0.0 and tag it", () => {
    const out = ".callsign/manifests/callsign-manifest-1.0.0.json";
    const manifest = callsign("manifest", "--release", "1.0.0", "--out", out);
    assert.equal(manifest.status, 0);
    const written = JSON.parse(read(out));
    assert.equal(written.release, "1.0.0");
    assert.equal(written.commit, git("rev-parse", "HEAD"));
    assert.equal(Object.keys(written.errors).length, 7);
    oldLine = written.errors[paymentCode].line;

    git("add", "-A");
    git("commit", "-qm", "Release 1.0.0");
    git("tag", "v1.0.0");
    git("push", "-q", "origin", "main", "v1.0.0");
  });

  let v1;
  test("5. deploy 1.0.0: the tagged source runs as its own production process", async () => {
    v1 = await deploy("1.0.0");
    const order = await (await fetch(`${v1}/orders/1001`)).json();
    assert.equal(order.status, "paid");
  });

  let report; // the event as Sentry would show it
  let incident; // what the customer saw
  test("6. capture a production error: the customer sees a reference, Sentry gets the code", async () => {
    const res = await post(v1, "/checkout", bugRequest);
    assert.equal(res.status, 500);
    incident = JSON.parse(res.text);
    assert.equal(incident.code, paymentCode);
    assert.ok(incident.incidentId);
    assert.ok(!res.text.includes("Payment provider unavailable"), "the internal message must not reach the customer");

    for (let i = 0; i < 50 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 50));
    report = events[0];
    assert.equal(report.release, "1.0.0");
    assert.equal(report.tags["callsign.code"], paymentCode);
    assert.equal(report.exception.values[0].value, "Payment provider unavailable");

    // A SyntaxError from JSON.parse has no throw site in source: reported without an invented code.
    const bad = await post(v1, "/checkout", "{ not json");
    assert.equal(bad.status, 500);
    assert.equal(JSON.parse(bad.text).code, undefined);
    for (let i = 0; i < 50 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(events.length, 2);
    assert.equal(events[1].tags["callsign.code"], undefined);
  });

  test("7. resolve the report against the deployed version: exact file and line, verified in the tagged source", () => {
    const code = report.tags["callsign.code"];
    const found = callsign("inspect", code, "--manifest", report.release);
    assert.equal(found.status, 0, JSON.stringify(found.json));
    const released = found.json.released; // the code as it was in the deployed release
    assert.equal(released.file, "src/payments.js");
    assert.equal(released.symbol, "charge");
    assert.equal(released.line, oldLine);
    const tagged = git("show", `v${report.release}:${released.file}`).split("\n");
    assert.ok(tagged[released.line - 1].includes(code), `line ${released.line} of the tagged file carries ${code}`);
    assert.match(tagged[released.line - 1], /Payment provider unavailable/);
  });

  let v2;
  test("8. fix the bug and release 1.0.1: the code survives, the line moves, the old report still resolves", async () => {
    git("switch", "-q", "-c", "fix/test-card-outage");
    let source = read("src/payments.js");
    source = source
      .replace(
        "export class PaymentDeclined extends Error {}\n",
        `export class PaymentDeclined extends Error {}\n\nconst TEST_OUTAGE_CARD = "4000000000000077";\n\n/** Card numbers are 12 to 19 digits. */\nfunction assertCardFormat(card) {\n  if (!/^\\d{12,19}$/.test(card)) {\n    throw new Error("Card number is not valid");\n  }\n}\n`,
      )
      .replace("  if (card === \"4000000000000002\")", "  assertCardFormat(card);\n  if (card === \"4000000000000002\")")
      .replace('if (card.startsWith("4000")) {\n    // Bug: every test card in the 4000 range is treated as a provider outage.', 'if (card === TEST_OUTAGE_CARD) {\n    // Fixed: only the one test card that simulates an outage reaches this branch.');
    assert.ok(source.includes("TEST_OUTAGE_CARD) {"), "the fix applied");
    write("src/payments.js", source);

    // The new validation error has no code yet: CI would fail on it.
    assert.equal(callsign("check", "--changed", "main").status, 1);
    assert.equal(callsign("generate").status, 0);
    assert.equal(callsign("check", "--changed", "main").status, 0);

    const pr = callsign("diff", "main").json;
    assert.deepEqual([pr.summary.added, pr.summary.retired, pr.summary.relocated, pr.summary.modified], [1, 0, 0, 0]);
    assert.equal(pr.added[0].message, "Card number is not valid");

    git("add", "-A");
    git("commit", "-qm", "Only treat the outage test card as an outage");
    git("switch", "-q", "main");
    git("merge", "-q", "--ff-only", "fix/test-card-outage");

    assert.equal(callsign("manifest", "--release", "1.0.1", "--out", ".callsign/manifests/callsign-manifest-1.0.1.json").status, 0);
    git("add", "-A");
    git("commit", "-qm", "Release 1.0.1");
    git("tag", "v1.0.1");
    git("push", "-q", "origin", "main", "v1.0.1");

    v2 = await deploy("1.0.1");
    // The same request that failed in 1.0.0 now succeeds, and nothing new reached Sentry.
    const retry = await post(v2, "/checkout", { amount: 500, card: "4000000000000099" });
    assert.equal(retry.status, 200);
    assert.equal(events.length, 2);
    // The exact card from the report still reproduces the (intended) outage, with the same persistent code.
    const outage = await post(v2, "/checkout", bugRequest);
    assert.equal(JSON.parse(outage.text).code, paymentCode);

    // The code never changed. Release 1.0.0's report resolves to 1.0.0's line; 1.0.1's to the new line.
    const before = callsign("inspect", paymentCode, "--manifest", "1.0.0").json.released;
    const after = callsign("inspect", paymentCode, "--manifest", "1.0.1").json.released;
    assert.equal(before.line, oldLine);
    assert.ok(after.line > oldLine, `line moved from ${oldLine} to ${after.line}`);
    assert.equal(callsign("inspect", paymentCode).json.source.line, after.line);
    assert.match(git("show", "v1.0.1:src/payments.js").split("\n")[after.line - 1], new RegExp(paymentCode));

    // Release notes: what changed in the error catalogue between the two deployed versions.
    const diff = callsign("diff", "1.0.0", "1.0.1").json;
    assert.deepEqual([diff.summary.added, diff.summary.retired, diff.summary.unchanged], [1, 0, 7]);
    assert.equal(callsign("check").status, 0);
  });
});
