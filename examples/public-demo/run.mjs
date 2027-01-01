// Callsign public demo: one error code, from a shopper's failed checkout to the exact
// source line, a fix, and three months of refactoring — with the code unchanged throughout.
//
// Everything here is live: a real (small) store API is started, a real checkout is posted to
// it, the real Callsign CLI (this repo's build) assigns and looks up the code, and every step
// is asserted. There is no network and no AI model. The "agent" is a scripted stand-in: it
// runs the same commands a coding agent runs (`inspect`, `check`, `generate`) and applies the
// small fix printed as a diff, so the demo plays identically for everyone. It makes no claim
// that debugging gets faster — it shows a code naming one line, and keeping that name.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, createWriteStream } from "node:fs";
import { createServer as netServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)); // examples/public-demo
const repo = resolve(here, "../..");
const cliBin = join(repo, "packages/cli/dist/bin.js");
const runtimeDir = join(repo, "packages/runtime");
const appSource = join(here, "app");

const args = process.argv.slice(2);
const useColor = process.stdout.isTTY && !process.env.NO_COLOR && !args.includes("--no-color");
const step = args.includes("--step");
const keep = args.includes("--keep") || step;
let transcriptPath = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--transcript") transcriptPath = args[++i];
  else if (!["--step", "--keep", "--no-color"].includes(args[i])) {
    console.error(`Unknown argument: ${args[i]}\nUsage: node run.mjs [--step] [--keep] [--transcript <file>] [--no-color]`);
    process.exit(2);
  }
}
if (args.includes("--help") || args.includes("-h")) {
  console.log("Usage: node run.mjs [--step] [--keep] [--transcript <file>] [--no-color]\n  --step        pause in the browser-friendly spots (Act 1 and Act 2 stay live; press Enter to continue)\n  --keep        keep the demo workspace and print its path (implied by --step)\n  --transcript  also write everything printed to a file\n  --no-color    plain output (piped output is already plain)");
  process.exit(0);
}

const c = {
  bold: useColor ? "\x1b[1m" : "",
  cyan: useColor ? "\x1b[36m" : "",
  green: useColor ? "\x1b[32m" : "",
  dim: useColor ? "\x1b[2m" : "",
  reset: useColor ? "\x1b[0m" : "",
};
let transcript;
let checks = 0;
function out(line = "") {
  process.stdout.write(line + "\n");
  transcript?.write(line + "\n");
}
function say(line = "") {
  out(line);
}
function ok(msg) {
  checks++;
  out(`  ${c.green}ok${c.reset}  ${msg}`);
}
function cmdShown(text) {
  out(`  ${c.dim}$ ${text}${c.reset}`);
}
function banner(title, subtitle) {
  out();
  out(`${c.bold}${c.cyan}${title}${c.reset}`);
  if (subtitle) out(`  ${subtitle}`);
  out();
}

let rl = null;
async function pause(msg) {
  if (!step || !process.stdin.isTTY) return; // piped stdin cannot be a presenter pressing Enter
  say(`  >> ${msg}`);
  say(`  >> The shop is still running at ${serverUrl} - open it, try the cards, then:`);
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  await new Promise((res) => {
    const done = () => {
      rl.off("close", done);
      res();
    };
    rl.once("close", done); // Ctrl-D / EOF ends the pause instead of hanging
    rl.question("  [press Enter to continue] ", done);
  });
}

// ---- Callsign CLI ---------------------------------------------------------------------------

function callsign(...cliArgs) {
  const r = spawnSync(process.execPath, [cliBin, ...cliArgs, "--json"], { cwd: app, encoding: "utf8" });
  assert.ok(r.status === 0 || r.status === 1, `callsign ${cliArgs.join(" ")} exited ${r.status} (expected 0 or 1): ${r.stdout}${r.stderr}`);
  return { status: r.status, json: JSON.parse(r.stdout) };
}

// ---- the demo server ------------------------------------------------------------------------

let child = null;
let childLog = "";
let serverUrl = null;
let serverPort = null;

async function freePort() {
  const srv = netServer().listen(0, "127.0.0.1");
  await new Promise((res) => srv.on("listening", res));
  const { port } = srv.address();
  srv.close();
  return port;
}

async function startServer() {
  serverPort = await freePort();
  serverUrl = `http://127.0.0.1:${serverPort}`;
  child = spawn(process.execPath, ["src/server.js"], {
    cwd: app,
    env: { ...process.env, PORT: String(serverPort) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => (childLog += d));
  child.stderr.on("data", (d) => (childLog += d));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${serverUrl}/orders/1001`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`demo server did not start. Log:\n${childLog}`);
}

async function stopServer() {
  if (!child) return;
  const exited = new Promise((res) => child.on("exit", res));
  child.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
  child = null;
}

async function postCheckout(card) {
  const r = await fetch(`${serverUrl}/checkout`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: 500, card }),
  });
  const text = await r.text();
  return { status: r.status, text, json: text ? JSON.parse(text) : {} };
}

// ---- source helpers -------------------------------------------------------------------------

function readApp(file) {
  return readFileSync(join(app, file), "utf8").replace(/\r\n/g, "\n");
}
function writeApp(file, text) {
  writeFileSync(join(app, file), text);
}
function replaceOnce(file, from, to, what) {
  const source = readApp(file);
  assert.ok(source.includes(from), `expected to find ${what} in ${file}:\n${from}`);
  writeApp(file, source.replace(from, to));
}
function excerpt(file, line, before = 3, after = 3) {
  const lines = readApp(file).split("\n");
  const from = Math.max(1, line - before);
  const to = Math.min(lines.length, line + after);
  for (let n = from; n <= to; n++) {
    const marker = n === line ? ">" : " ";
    out(`    ${marker} ${String(n).padStart(2)} | ${lines[n - 1]}`);
  }
}
function sourceContains(needle) {
  const walk = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  return walk(join(app, "src")).some((p) => readFileSync(p, "utf8").replace(/\r\n/g, "\n").includes(needle));
}

// ---- workspace ------------------------------------------------------------------------------

assert.ok(existsSync(cliBin), "Callsign CLI is not built. Run `pnpm build` first (the `pnpm demo` script does both).");
if (transcriptPath) transcript = createWriteStream(resolve(transcriptPath));

const work = mkdtempSync(join(tmpdir(), "callsign-demo-"));
const app = join(work, "store");
cpSync(appSource, app, { recursive: true });
mkdirSync(join(app, "node_modules/@callsign-dev"), { recursive: true });
symlinkSync(runtimeDir, join(app, "node_modules/@callsign-dev/runtime"), process.platform === "win32" ? "junction" : "dir");

let failed = false;
process.on("SIGINT", () => {
  child?.kill();
  console.error("\nDemo interrupted. Workspace kept at: " + work);
  process.exit(130);
});

const SHOPPER_CARD = "4000000000000099"; // an ordinary 4000-range test card ending 0099
const OUTAGE_CARD = "4000000000000077"; // the dedicated outage-simulator test card

try {
  out(`${c.bold}Callsign public demo${c.reset} - one error code, from a shopper to the source, and on through three months of changes.`);
  out("Everything below is live: a real store API, a real checkout request, the real Callsign CLI.");
  out("No network, no AI model. The \"agent\" is a scripted stand-in: it runs the same commands a coding");
  out("agent runs (inspect, check, generate) and applies the fix shown as a diff, so this plays the same");
  out("for everyone. Your own agent does the reading and editing; Callsign hands it the exact line.");
  out(`${c.dim}This demo makes no claim that debugging gets faster. It shows a code naming one line - and keeping that name.${c.reset}`);

  // ------------------------------------------------------------- setup
  banner("SETUP", "a small store API gets error codes (the quiet part an agent does once, up front)");
  cmdShown("callsign init --namespace STORE");
  const init = callsign("init", "--namespace", "STORE");
  assert.equal(init.status, 0, JSON.stringify(init.json));
  cmdShown("callsign generate");
  const generated = callsign("generate");
  assert.equal(generated.status, 0, JSON.stringify(generated.json));
  ok(`${generated.json.assigned.length} error sites got a code in source + .callsign/errors.json`);
  cmdShown("callsign check");
  assert.equal(callsign("check").status, 0);
  ok("callsign check: pass");

  const site = callsign("scan").json.sites.find((s) => s.message === "Payment provider unavailable");
  assert.ok(site?.code, "the outage throw should have a code after generate");
  const CODE = site.code;
  const atStart = { file: site.file, line: site.line, symbol: site.symbol, message: site.message };
  ok(`remember this code: ${CODE}  (${atStart.file}:${atStart.line}, in ${atStart.symbol}())`);

  await startServer();
  ok(`shop running at ${serverUrl} (checkout page there; Ctrl-C stops the demo)`);

  // ------------------------------------------------------------- act 1
  banner("ACT 1 - A shopper pays, and it fails", `POST /checkout with card ${SHOPPER_CARD}`);
  const first = await postCheckout(SHOPPER_CARD);
  assert.equal(first.status, 500, first.text);
  assert.equal(first.json.code, CODE, first.text);
  assert.ok(first.json.incidentId, first.text);
  assert.ok(!first.text.includes("Payment provider unavailable"), "the internal message must not reach the shopper");
  say(`  POST /checkout -> 500 ${first.text}`);
  out();
  say("  What the shopper sees:");
  say("    Something went wrong. Please try again later.");
  say(`    Error code: ${c.bold}${CODE}${c.reset} (incident ${first.json.incidentId})`);
  ok("the shopper sees a code and an incident id - never the internal message or a stack trace");
  out();
  say("  Support forwards the shopper's screenshot: \"I tried to pay and got an error page.");
  say(`  Card ending 0099. The code on the page is ${CODE}.\"`);
  say(`  You to your agent: "Find out why ${CODE} failed, and fix it."`);
  await pause("Reproduce it in the browser: the card field already holds the shopper's card.");

  // ------------------------------------------------------------- act 2
  banner("ACT 2 - The agent is handed the code", "no log-diving, no guessing from a message: one lookup");
  await stopServer();
  cmdShown(`callsign inspect ${CODE} --json`);
  const inspected = callsign("inspect", CODE);
  assert.equal(inspected.status, 0, JSON.stringify(inspected.json));
  const src = inspected.json.source;
  assert.equal(inspected.json.sourceVerified, true);
  assert.equal(src.file, atStart.file);
  assert.equal(src.line, atStart.line);
  say(`  -> ${src.file}:${src.line}  in ${src.symbol}()  [${inspected.json.kind}] "${inspected.json.message}"`);
  ok("the code resolves to one exact place in the source");
  out();
  say("  The agent opens that line and the branch above it:");
  excerpt(src.file, src.line, 4, 1);

  say();
  say("  Diagnosis: `card.startsWith(\"4000\")` sends every 4000-range test card into the outage");
  say("  branch. Only the dedicated outage-simulator card should. The fix:");
  say("    --- src/payments.js");
  say("    +++ src/payments.js");
  say("    + const TEST_OUTAGE_CARD = \"4000000000000077\";");
  say("    + function assertCardFormat(card) {           // new validation, shifts lines below");
  say("    +   if (!/^\\d{12,19}$/.test(card)) {");
  say("    +     throw new Error(\"Card number is not valid\");");
  say("    +   }");
  say("    + }");
  say("    +   assertCardFormat(card);");
  say(`    -   if (card.startsWith("4000")) {`);
  say(`    -     // Bug: every card in the 4000 test range is treated as a provider outage`);
  say(`    +   if (card === TEST_OUTAGE_CARD) {`);
  say("    +     // Only the dedicated outage-simulator card reaches this branch.");

  replaceOnce(
    "src/payments.js",
    "export class PaymentDeclined extends Error {}\n",
    'export class PaymentDeclined extends Error {}\n\nconst TEST_OUTAGE_CARD = "4000000000000077";\n\n/** Card numbers are 12 to 19 digits. */\nfunction assertCardFormat(card) {\n  if (!/^\\d{12,19}$/.test(card)) {\n    throw new Error("Card number is not valid");\n  }\n}\n',
    "the PaymentDeclined class line",
  );
  replaceOnce("src/payments.js", '  if (card === "4000000000000002")', "  assertCardFormat(card);\n  if (card === \"4000000000000002\")", "the decline branch");
  replaceOnce(
    "src/payments.js",
    'if (card.startsWith("4000")) {\n    // Bug for the demo: every card in the 4000 test range is treated as a provider outage,\n    // even though only one of them (4000000000000077) is meant to simulate an outage.',
    "if (card === TEST_OUTAGE_CARD) {\n    // Only the dedicated outage-simulator card reaches this branch.",
    "the buggy prefix branch",
  );
  ok("agent applied the fix (the code in the identify(...) call was left untouched)");

  say();
  say("  Before finishing, the agent runs the check - and it does not pass yet:");
  cmdShown("callsign check --json");
  const failing = callsign("check");
  assert.equal(failing.status, 1, "check should fail: the new validation error has no code");
  for (const issue of failing.json.issues ?? []) say(`    ${issue.file ?? ""}:${issue.line ?? ""} ${issue.type ?? ""}`.trim());
  ok("check fails as it should: the new error needs its own code");
  cmdShown("callsign generate --json");
  const regen = callsign("generate");
  assert.equal(regen.status, 0, JSON.stringify(regen.json));
  const validation = regen.json.assigned.find((s) => s.message === "Card number is not valid");
  assert.ok(validation?.code && validation.code !== CODE, "the new validation error gets its own, different code");
  ok(`generate gave the new error ${validation.code} (a different code, for a different error)`);
  cmdShown("callsign check");
  assert.equal(callsign("check").status, 0);
  ok("callsign check: pass");
  const afterFix = callsign("inspect", CODE).json;
  assert.equal(afterFix.source.line > atStart.line, true, "the helper above moved the throw down");
  ok(`${CODE} is still the same code, now at line ${afterFix.source.line} (the fix moved the line, not the code)`);

  await startServer();
  const retry = await postCheckout(SHOPPER_CARD);
  assert.equal(retry.status, 200, retry.text);
  ok(`the shopper's card (${SHOPPER_CARD}) now succeeds: ${retry.text}`);
  const simulator = await postCheckout(OUTAGE_CARD);
  assert.equal(simulator.status, 500, simulator.text);
  assert.equal(simulator.json.code, CODE, simulator.text);
  ok(`the outage-simulator card still fails as designed - with the same ${CODE}`);
  await pause("Same page, same shop: try the shopper's card and the simulator card side by side.");

  // ------------------------------------------------------------- act 3
  banner("ACT 3 - Three months later: the app changes, the code does not", "a routine refactor, done the way a person or an agent would do it");
  await stopServer();
  say("  The refactor:");
  say("    1. move   src/payments.js        -> src/billing/charge.js");
  say("    2. rename charge()               -> processPayment()   (call site in server.js updated)");
  say("    3. reword \"Payment provider unavailable\" -> \"Issuer gateway unavailable\"");
  say("    4. add a module header comment (lines shift again)");
  say("  Nobody touches the code in identify(...). That is the point.");

  let moved = readApp("src/payments.js")
    .replace('throw identify(new Error("Payment provider unavailable")', 'throw identify(new Error("Issuer gateway unavailable")')
    .replace("export async function charge({ amount, card })", "export async function processPayment({ amount, card })");
  assert.ok(moved.includes("Issuer gateway unavailable") && moved.includes("function processPayment"), "the refactor edits applied");
  moved =
    "// Billing: charges a card through the (simulated) provider.\n// Error codes in this file are assigned by Callsign; keep the identify(...) wrappers.\n\n" + moved;
  mkdirSync(join(app, "src/billing"), { recursive: true });
  writeApp("src/billing/charge.js", moved);
  rmSync(join(app, "src/payments.js"));
  replaceOnce("src/server.js", 'import { PaymentDeclined, charge } from "./payments.js";', 'import { PaymentDeclined, processPayment } from "./billing/charge.js";', "the payments import");
  replaceOnce("src/server.js", "await charge({ amount:", "await processPayment({ amount:", "the charge call");

  cmdShown("callsign generate --json");
  const moved_gen = callsign("generate");
  assert.equal(moved_gen.status, 0, JSON.stringify(moved_gen.json));
  const change = (moved_gen.json.registry?.changes ?? []).find((ch) => ch.code === CODE);
  ok(`generate updated the registry for ${CODE} in place${change?.fields ? ` (${change.fields.join(", ")})` : ""} - no new code minted for it`);
  cmdShown("callsign check");
  assert.equal(callsign("check").status, 0);
  ok("callsign check: pass");

  say();
  cmdShown(`grep -r "Payment provider unavailable" src/`);
  assert.equal(sourceContains("Payment provider unavailable"), false, "the old message should be gone from the source");
  say("    (no matches - the wording the original report would have searched for no longer exists)");
  cmdShown(`callsign inspect ${CODE} --json`);
  const now = callsign("inspect", CODE).json;
  assert.equal(now.sourceVerified, true);
  assert.equal(now.source.file, "src/billing/charge.js");
  assert.equal(now.source.symbol, "processPayment");
  assert.equal(now.message, "Issuer gateway unavailable");
  say(`  -> ${now.source.file}:${now.source.line}  in ${now.source.symbol}()  [${now.kind}] "${now.message}"`);
  ok("the same code resolves to the new file, function and wording");

  await startServer();
  const stillSimulator = await postCheckout(OUTAGE_CARD);
  assert.equal(stillSimulator.status, 500, stillSimulator.text);
  assert.equal(stillSimulator.json.code, CODE, stillSimulator.text);
  ok(`and the shopper still sees ${CODE} when that branch fires today`);
  const stillShopper = await postCheckout(SHOPPER_CARD);
  assert.equal(stillShopper.status, 200, stillShopper.text);
  ok("the original shopper's card still succeeds (the Act 2 fix survived the refactor too)");
  await stopServer();

  // ------------------------------------------------------------- finale
  banner("FINALE - one code, before and after");
  out(`  ${c.bold}${CODE}${c.reset}`);
  const locWidth = Math.max(`${atStart.file}:${atStart.line}`.length, `${now.source.file}:${now.source.line}`.length) + 2;
  const symWidth = Math.max(`${atStart.symbol}()`.length, `${now.source.symbol}()`.length) + 2;
  out("  Act 1   " + `${atStart.file}:${atStart.line}`.padEnd(locWidth) + `${atStart.symbol}()`.padEnd(symWidth) + `"${atStart.message}"`);
  out("  Act 3   " + `${now.source.file}:${now.source.line}`.padEnd(locWidth) + `${now.source.symbol}()`.padEnd(symWidth) + `"${now.message}"`);
  out();
  out("  The file moved. The function was renamed. The message was reworded. The line moved twice.");
  out(`  The code the shopper saw in Act 1 is the code the shopper still sees today: ${CODE}.`);
  out(`${c.green}Demo passed:${c.reset} ${checks} checks. No claim about debugging speed - only that the code names one line, and keeps naming it.`);
  out();
  out("  Try it yourself:");
  out("    pnpm demo -- --step        watch it live, with the shop open in your browser");
  out("    pnpm demo -- --keep        keep the workspace and explore it afterwards");
  out("    pnpm demo -- --transcript demo-transcript.txt");
} catch (error) {
  failed = true;
  console.error(`\nDemo FAILED: ${error.message}`);
  if (childLog.trim()) console.error(`\nDemo server log (last lines):\n${childLog.split("\n").slice(-20).join("\n")}`);
  console.error(`Workspace kept for inspection: ${work}`);
} finally {
  await stopServer();
  rl?.close();
  if (!failed && !keep) rmSync(work, { recursive: true, force: true });
  else if (!failed) out(`Workspace kept at: ${work}`);
  transcript?.end();
  if (failed) process.exitCode = 1;
}
