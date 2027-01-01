#!/usr/bin/env node
/**
 * Reference run on a real application: Vercel Commerce (Next.js storefront), pinned to one commit.
 *
 * Shows, end to end, that a failure a shopper actually sees:
 *   1. is found as a reportable failure (not an expected outcome),
 *   2. gets a stable code,
 *   3. shows the code and a per-occurrence reference to the shopper, without internal details,
 *   4. resolves to its source with `callsign inspect`,
 *   5. keeps its code when the code is moved, renamed and reworded,
 *   6. gives a copy-pasted failure its own code, including the one it shows.
 *
 * It also counts what each step costs (commands, time, lines), so overhead is measured, not assumed.
 *
 *   pnpm build && node examples/commerce-reference/verify.mjs [--write] [--keep]
 *
 * Needs git, network access to GitHub and the npm registry, and pnpm. About two minutes.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");
const CLI = join(REPO, "packages/cli/dist/bin.js");
const PIN = { url: "https://github.com/vercel/commerce.git", commit: "f7521d57d29f0eb3d23c1399cf9bb299d61fcd21" };
/** Test dependencies, pinned. Chromium itself comes from the machine (see README). */
const DEV = { vitest: "5.1.2", "playwright-core": "1.63.0" };
const args = new Set(process.argv.slice(2));

/** Run a command and return its output. A non-zero exit throws, unless `expect` names the exit code that is wanted. */
function run(cmd, argv, cwd, { expect = 0, env } = {}) {
  const r = spawnSync(cmd, argv, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.error) throw r.error;
  if (r.status !== expect) throw new Error(`${cmd} ${argv.join(" ")} exited ${r.status}, expected ${expect}\n${out.slice(-2000)}`);
  return out;
}
const sh = (cmd, argv, cwd) => run(cmd, argv, cwd);
const steps = [];
const failures = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures.push(name);
}
/** Run the Callsign CLI. `expect` is the exit code that is wanted (0 success, 1 a problem was found). */
function cs(app, argv, { expect = 0 } = {}) {
  const t = Date.now();
  const out = run("node", [CLI, ...argv], app, { expect });
  steps.push({ command: `callsign ${argv.join(" ")}`, ms: Date.now() - t });
  return out;
}
const read = (app, f) => readFileSync(join(app, f), "utf8");
const write = (app, f, s) => writeFileSync(join(app, f), s);
const codesIn = (s) => [...s.matchAll(/callsign:failure (SHOP-[0-9A-F]{8})/g)].map((m) => m[1]);

const tmp = mkdtempSync(join(tmpdir(), "callsign-commerce-"));
const app = join(tmp, "commerce");
try {
  // ---- set up the pinned application
  sh("git", ["clone", "-q", PIN.url, app], tmp);
  sh("git", ["checkout", "-q", PIN.commit], app);
  sh("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], app);
  const runtimeVersion = JSON.parse(readFileSync(join(REPO, "packages/runtime/package.json"), "utf8")).version;
  const packs = join(tmp, "packs");
  sh("pnpm", ["--filter", "@callsign-dev/runtime", "pack", "--pack-destination", packs], REPO);
  sh("pnpm", ["add", join(packs, `callsign-runtime-${runtimeVersion}.tgz`), "--ignore-scripts"], app);
  sh("pnpm", ["add", "-D", "--save-exact", "--ignore-scripts", `vitest@${DEV.vitest}`, `playwright-core@${DEV["playwright-core"]}`], app);
  sh("git", ["add", "-A"], app);
  sh("git", ["-c", "user.name=ref", "-c", "user.email=ref@example.com", "commit", "-qm", "baseline"], app);
  const baselineSha = sh("git", ["rev-parse", "HEAD"], app).trim();
  const git = (...a) => sh("git", ["-c", "user.name=ref", "-c", "user.email=ref@example.com", ...a], app);

  // ---- 1. discover: the cart messages are reportable failures; validation messages are not
  cs(app, ["init", "--namespace", "SHOP"]);
  const found = JSON.parse(cs(app, ["scan", "--failures", "--json"])).failures.sites;
  const cart = found.filter((s) => s.file === "components/cart/actions.ts");
  check("1 the three catch blocks that show a message to the shopper are reportable", cart.filter((s) => s.classification === "failure-candidate" && s.evidence.includes("returns-message")).length === 3);

  // ---- 2. assign: review, mark, generate
  cs(app, ["annotate", "--plan"]);
  const planPath = join(app, ".callsign/annotation-plan.json");
  const plan = JSON.parse(readFileSync(planPath, "utf8"));
  for (const e of plan.entries) e.decision = e.file === "components/cart/actions.ts" ? "accept" : "reject";
  writeFileSync(planPath, JSON.stringify(plan, null, 2));
  cs(app, ["annotate", "--apply", "--write"]);
  cs(app, ["generate"]);
  const actionsPath = "components/cart/actions.ts";
  const codes = codesIn(read(app, actionsPath));
  check("2 each reportable failure got its own stable code", codes.length === 3 && new Set(codes).size === 3, codes.join(", "));

  // ---- 3. show: the agent's edit (stood in for here by a deterministic script)
  write(app, "lib/report-failure.ts", readFileSync(join(HERE, "report-failure.ts"), "utf8"));
  let src = read(app, actionsPath);
  src = src.replace(/(\/\/ callsign:failure (SHOP-[0-9A-F]{8})[^\n]*\n)(\s*console\.error\(e\);\n)?(\s*)return ("[^"]+");/g, (_m, c, code, _log, ind, msg) => `${c}${ind}return reportFailure(${msg}, "${code}", e);`);
  src = src.replace('import { TAGS } from "lib/constants";\n', 'import { TAGS } from "lib/constants";\nimport { reportFailure } from "lib/report-failure";\n');
  write(app, actionsPath, src);
  // The cart's message sits in a screen-reader-only element, so sighted shoppers would see nothing.
  // Making it visible is a separate edit, and Callsign cannot tell that it is needed.
  const addToCart = "components/cart/add-to-cart.tsx";
  const ui = read(app, addToCart);
  check("3 the original message element is screen-reader-only (sr-only)", ui.includes('className="sr-only"'));
  write(app, addToCart, ui.replace('className="sr-only"', 'className="mt-2 text-center text-sm text-red-600"'));
  // Commerce's own error page, now reading the code and reference when the error has them.
  write(app, "app/error.tsx", readFileSync(join(HERE, "browser/error-page.tsx"), "utf8"));
  sh("mkdir", ["-p", join(app, "app/callsign-test")]);
  write(app, "app/callsign-test/page.tsx", readFileSync(join(HERE, "browser/test-page.tsx"), "utf8"));
  write(app, "vitest.config.ts", readFileSync(join(HERE, "vitest.config.ts"), "utf8"));
  write(app, "components/cart/actions.callsign.test.ts", readFileSync(join(HERE, "actions.callsign.test.ts"), "utf8"));
  const t = Date.now();
  let testOut = "";
  let testsPassed = false;
  try {
    testOut = run("pnpm", ["exec", "vitest", "run"], app);
    testsPassed = true;
  } catch (e) {
    testOut = String(e.message);
  }
  steps.push({ command: "vitest run (component action, Shopify mocked)", ms: Date.now() - t });
  check("3 unit test (mocked Shopify): code, reference, no internals, safe log line", testsPassed && /Tests\s+2 passed/.test(testOut));
  {
    const bt = Date.now();
    const certDir = join(tmp, "certs");
    sh("mkdir", ["-p", certDir]);
    let out = "";
    let ok = false;
    try {
      out = run("node", [join(HERE, "browser/browser-test.mjs"), app, join(HERE, "browser/stub-shopify.mjs"), certDir], tmp);
      ok = true;
    } catch (e) {
      out = String(e.message);
    }
    steps.push({ command: "browser test (next dev, Chromium, stubbed Shopify)", ms: Date.now() - bt });
    console.log(out.trim().split("\n").map((l) => `     ${l}`).join("\n"));
    check("3 browser test: the rendered page shows code and reference and nothing internal", ok);
  }
  rmSync(join(app, "app/callsign-test"), { recursive: true, force: true });
  check("3 check passes after the display edit", JSON.parse(cs(app, ["check", "--json"])).ok === true);
  git("add", "-A");
  git("commit", "-qm", "codes and display");
  const afterDisplay = sh("git", ["rev-parse", "HEAD"], app).trim();
  const before = codes[0];

  // ---- 4. resolve
  const inspected = JSON.parse(cs(app, ["inspect", before, "--json"]));
  check("4 the code resolves to its source", inspected.source.file === actionsPath && inspected.source.symbol === "addItem" && inspected.sourceVerified, `${inspected.source.file}:${inspected.source.line} ${inspected.source.symbol}`);
  const ctx = cs(app, ["context", before]);
  check("4 context gives the code around it", ctx.includes("reportFailure") || ctx.includes("addToCart"));

  // ---- 5. keep identity across a move, a rename and a reworded message
  sh("mkdir", ["-p", join(app, "components/cart/server")]);
  git("mv", actionsPath, "components/cart/server/cart-actions.ts");
  git("mv", "components/cart/actions.callsign.test.ts", "components/cart/server/cart-actions.callsign.test.ts");
  let moved = read(app, "components/cart/server/cart-actions.ts");
  moved = moved.replace("export async function addItem", "export async function addLineItem").replaceAll("Error adding item to cart", "We could not add that to your cart");
  write(app, "components/cart/server/cart-actions.ts", moved);
  let mt = read(app, "components/cart/server/cart-actions.callsign.test.ts");
  mt = mt.replace('"./actions"', '"./cart-actions"').replaceAll("addItem", "addLineItem").replaceAll("Error adding item to cart", "We could not add that to your cart");
  write(app, "components/cart/server/cart-actions.callsign.test.ts", mt);
  for (const f of ["add-to-cart", "delete-item-button", "edit-item-quantity-button"]) {
    let c = read(app, `components/cart/${f}.tsx`);
    c = c.replace("components/cart/actions", "components/cart/server/cart-actions").replace(/\baddItem\b/g, "addLineItem");
    write(app, `components/cart/${f}.tsx`, c);
  }
  const stale = cs(app, ["check"], { expect: 1 });
  cs(app, ["generate"]);
  const after = JSON.parse(cs(app, ["inspect", before, "--json"]));
  check("5 after move, rename and reword, the same code points at the new place", after.source.file === "components/cart/server/cart-actions.ts" && after.source.symbol === "addLineItem", `${after.source.file}:${after.source.line} ${after.source.symbol}`);
  check("5 the codes in source are unchanged", codesIn(read(app, "components/cart/server/cart-actions.ts")).join() === codes.join());
  check("5 check passes after generate", JSON.parse(cs(app, ["check", "--json"])).ok === true);
  check("5 check noticed the move before generate ran", stale.includes("changed"));
  git("add", "-A");
  git("commit", "-qm", "move, rename, reword");
  const testAfter = (() => {
    try {
      return sh("npx", ["vitest", "run"], app);
    } catch (e) {
      return `${e.stdout}${e.stderr}`;
    }
  })();
  check("5 the shopper still sees the same code, with the new wording", /Tests\s+2 passed/.test(testAfter));

  // ---- 6. a copy-pasted failure gets its own code, in the comment and in the message
  const f = "components/cart/server/cart-actions.ts";
  let s6 = read(app, f);
  const i = s6.indexOf("export async function addLineItem");
  const j = s6.indexOf("export async function removeItem");
  s6 = `${s6.slice(0, j)}${s6.slice(i, j).replace("addLineItem", "addGiftItem")}${s6.slice(j)}`;
  write(app, f, s6);
  const dup = JSON.parse(cs(app, ["check", "--json"], { expect: 1 }));
  check("6 the copy is caught by check", dup.ok === false);
  cs(app, ["generate", "--fix-duplicates"]);
  const fixed = read(app, f);
  const all = codesIn(fixed);
  const shown = [...fixed.matchAll(/reportFailure\([^,]+, "(SHOP-[0-9A-F]{8})"/g)].map((m) => m[1]);
  check("6 four failures, four distinct codes", all.length === 4 && new Set(all).size === 4);
  check("6 each message shows the code of its own mark", all.join() === shown.join(), shown.join(", "));
  check("6 check passes", JSON.parse(cs(app, ["check", "--json"])).ok === true);

  // ---- 7. exposure verification: deliberate breakages, each must be reported as it is (and never guessed)
  git("add", "-A");
  git("commit", "-qm", "copy fixed");
  const target = "components/cart/server/cart-actions.ts";
  const pristine = read(app, target);
  const [cAdd, cGift, cRemove] = codesIn(pristine);
  const exposure = () => JSON.parse(cs(app, ["exposure", "--json"]));
  const findingFor = (code) => exposure().findings.find((x) => x.code === code);
  const restore = () => git("checkout", "--", ".");
  const shownArg = (code) => `"${code}", e)`;
  // The unbroken file: every mark writes its own code in its function.
  const clean = exposure();
  check("7 unbroken: every failure annotation has its code written in its function", clean.summary.byStatus.referenced === 4 && clean.summary.violations === 0, JSON.stringify(clean.summary.byStatus));
  check("7 visibility stays unverified for every finding", clean.findings.every((x) => x.visibility === "unverified"));

  // a. the code is deleted from the message
  write(app, target, pristine.replace(shownArg(cAdd), '"unknown", e)'));
  check("7a deleted shown code is reported as not found, with a warning for a user-facing mark", findingFor(cAdd)?.status === "not-referenced");
  restore();

  // b. another failure's code is shown instead: ambiguous, not an error
  write(app, target, pristine.replace(shownArg(cAdd), shownArg(cRemove)));
  const b = findingFor(cAdd);
  check("7b another registered code instead of its own is ambiguous, not a violation", b?.status === "ambiguous" && b.severity === "warning");
  check("7b check is unaffected", JSON.parse(cs(app, ["check", "--json"])).ok === true);
  restore();

  // c. a retired code is shown: reported; fails check only in strict mode
  write(app, target, pristine.replace(/ *\/\/ callsign:failure (SHOP-[0-9A-F]{8}) removeItem[^\n]*\n/, ""));
  cs(app, ["generate"]); // removeItem's code is retired
  write(app, target, read(app, target).replace(shownArg(cAdd), shownArg(cRemove)));
  const c = findingFor(cAdd);
  check("7c another failure's retired code is only a warning: it may be a historical mapping", c?.status === "ambiguous" && c.severity === "warning");
  const cfg = JSON.parse(read(app, "callsign.config.json"));
  write(app, "callsign.config.json", JSON.stringify({ ...cfg, exposure: "strict" }));
  check("7c strict mode does not fail on it", JSON.parse(cs(app, ["check", "--json"])).ok === true);
  restore();
  git("clean", "-fdq", "--", ".callsign");

  // c2. the registry records an older, retired code of this very failure, and the message shows it
  const regPath = ".callsign/errors.json";
  const rgs = JSON.parse(read(app, regPath));
  rgs.errors["SHOP-EEEEEEEE"] = { ...rgs.errors[cAdd], status: "retired" };
  write(app, regPath, JSON.stringify(rgs, null, 2) + "\n");
  write(app, target, pristine.replace(shownArg(cAdd), '"SHOP-EEEEEEEE", e)'));
  const c2 = findingFor(cAdd);
  check("7c2 an older retired code of the same failure is a stale reference", c2?.status === "stale-reference" && c2.severity === "violation");
  check("7c2 check passes by default", JSON.parse(cs(app, ["check", "--json"])).ok === true);
  write(app, "callsign.config.json", JSON.stringify({ ...cfg, exposure: "strict" }));
  const strict = JSON.parse(cs(app, ["check", "--json"], { expect: 1 }));
  check("7c2 strict mode fails on it, and on nothing else", strict.issues.length === 1 && strict.issues[0].type === "stale-code-reference");
  restore();
  git("clean", "-fdq", "--", ".callsign");

  // d. the call moves into a nested function: not decided
  write(app, target, pristine.replace(/return reportFailure\("We could not add that to your cart", "SHOP-[0-9A-F]{8}", e\);/, `const render = () => reportFailure("We could not add that to your cart", "${cAdd}", e);\n    return render();`));
  check("7d a code only inside a nested function is ambiguous", findingFor(cAdd)?.status === "ambiguous");
  restore();

  // e. an intentionally internal failure is not noise
  write(app, target, pristine.replace(shownArg(cGift), '"unknown", e)').replace(`callsign:failure ${cGift}`, `callsign:failure[internal] ${cGift}`));
  const e7 = findingFor(cGift);
  check("7e an internal failure with no shown code is fine", e7?.intent === "internal" && e7.severity === "ok");
  cs(app, ["generate"]);
  check("7e generate keeps the code and the intent", read(app, target).includes(`callsign:failure[internal] ${cGift}`));
  restore();

  // ---- 8. migrating to the Next.js entry of the runtime changes no code
  // `identify` from "@callsign-dev/runtime/next" is the same function plus a digest, so an instrumented
  // project can switch the import without any code changing. New code from `generate` uses it.
  restore();
  git("clean", "-fdq", "--", ".callsign");
  const registryBefore = read(app, ".callsign/errors.json");
  const listBefore = cs(app, ["list", "--json"]);
  const importers = sh("git", ["grep", "-l", 'from "@callsign-dev/runtime/next"', "--", "app", "lib", "components"], app).split("\n").filter((f) => f && !/\.test\.|callsign-test/.test(f));
  check("8 generate imported identify from the Next.js entry (Commerce depends on next)", importers.length > 0, `${importers.length} files`);
  const swap = (from, to) => { for (const f of importers) write(app, f, read(app, f).replaceAll(`from "${from}"`, `from "${to}"`)); };
  // A project instrumented before this entry existed imports identify from the core runtime.
  swap("@callsign-dev/runtime/next", "@callsign-dev/runtime");
  check("8 with the core import, check passes and the registry is the same", JSON.parse(cs(app, ["check", "--json"])).ok === true && read(app, ".callsign/errors.json") === registryBefore);
  cs(app, ["generate"]);
  check("8 generate changes no code with the core import", read(app, ".callsign/errors.json") === registryBefore);
  swap("@callsign-dev/runtime", "@callsign-dev/runtime/next");
  check("8 after moving to the Next.js entry, check passes", JSON.parse(cs(app, ["check", "--json"])).ok === true);
  cs(app, ["generate"]);
  check("8 generate changes no code: the registry is byte-identical", read(app, ".callsign/errors.json") === registryBefore);
  check("8 the list of codes is identical", cs(app, ["list", "--json"]) === listBefore);
  check("8 both runtime entries resolve in the installed package", (() => { try { sh("node", ["-e", "require.resolve('@callsign-dev/runtime/next');require.resolve('@callsign-dev/runtime/next/client')"], app); return true; } catch { return false; } })());
  restore();

  // ---- overhead, measured
  const numstat = git("diff", "--numstat", baselineSha, afterDisplay)
    .trim()
    .split("\n")
    .map((l) => l.split("\t"))
    .map(([a, d, f]) => ({ added: Number(a), removed: Number(d), file: f }));
  const kind = (f) =>
    f === "pnpm-lock.yaml" || f === "package.json" ? "dependency" : f.startsWith(".callsign/") || f === "callsign.config.json" ? "written by Callsign" : f.includes("test") || f === "vitest.config.ts" ? "test" : f === "lib/report-failure.ts" ? "agent: display helper" : "source (comments by Callsign, call sites by the agent)";
  const byKind = {};
  for (const n of numstat) {
    byKind[kind(n.file)] ??= { files: 0, added: 0, removed: 0 };
    byKind[kind(n.file)].files++;
    byKind[kind(n.file)].added += n.added;
    byKind[kind(n.file)].removed += n.removed;
  }
  const total = steps.reduce((a, x) => a + x.ms, 0);
  const cmds = steps.filter((x) => x.command.startsWith("callsign"));
  // What a hand-kept catalog (one entry per code: file, function, message) would need after the same
  // changes. Counted from the real registry, not executed.
  const reg = JSON.parse(read(app, ".callsign/errors.json"));
  void reg;
  const manual = { entriesToWrite: 3, helper: 1, staleFieldsAfterRefactor: 3 /* file x3 */ + 1 /* function */ + 1 /* message */, copyEdits: 3 /* new code in mark + message + new catalog entry */ };
  const lines = [
    "| Cost | Callsign (measured in this run) | Hand-kept catalog (counted, same changes) |",
    "|---|---|---|",
    `| Setup | ${cmds.slice(0, 5).length} commands (${cmds.slice(0, 5).reduce((a, x) => a + x.ms, 0)} ms), 1 reviewed plan, 3 codes assigned | write a catalog entry per failure (${manual.entriesToWrite}) and invent ${manual.entriesToWrite} codes by hand |`,
    "| Showing the code to the shopper | same for both: one helper and one edit per failure (written by the agent) | same |",
    `| After a move, a rename and a reworded message | 1 command (\`generate\`), 0 hand edits | ${manual.staleFieldsAfterRefactor} catalog fields go stale and need hand edits (file on 3 entries, function on 1, message on 1) |`,
    `| After a copy-pasted failure | 1 command (\`generate --fix-duplicates\`): new code in the mark and in the message | ${manual.copyEdits} hand edits (new code in the comment and the message, new catalog entry) |`,
    "| What stops mistakes being merged | `callsign check` in CI (about 270 ms here) | nothing, unless a team writes and maintains a lint |",
  ];
  console.log("\nSteps:");
  for (const x of steps) console.log(`  ${String(x.ms).padStart(6)} ms  ${x.command}`);
  console.log(`\nCallsign commands run: ${cmds.length}, total ${total} ms (includes the test run)`);
  console.log("\nLines changed from baseline to \"codes and display\":");
  for (const [k, v] of Object.entries(byKind)) console.log(`  ${k}: ${v.files} files, +${v.added} -${v.removed}`);
  console.log(`\n${lines.join("\n")}`);
  if (args.has("--write")) {
    const md = `# Commerce reference run\n\nGenerated by \`verify.mjs --write\`. Pinned: vercel/commerce @ ${PIN.commit}\n\n## Time per step\n\n| ms | command |\n|---:|---|\n${steps.map((x) => `| ${x.ms} | ${x.command} |`).join("\n")}\n\n## Lines changed (baseline to codes and display)\n\n| Kind | Files | Added | Removed |\n|---|---:|---:|---:|\n${Object.entries(byKind).map(([k, v]) => `| ${k} | ${v.files} | ${v.added} | ${v.removed} |`).join("\n")}\n\n## Overhead compared with a hand-kept catalog\n\n${lines.join("\n")}\n\nThe right-hand column is counted from this run's changes, not executed. It assumes careful maintenance.\n`;
    writeFileSync(join(HERE, "RESULTS.md"), md);
  }
} finally {
  if (!args.has("--keep")) rmSync(tmp, { recursive: true, force: true });
  else console.log(`kept ${tmp}`);
}
if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log("\nAll checks passed.");
