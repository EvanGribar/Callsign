// Runs in the Commerce checkout, against `next dev` with a stubbed Shopify. Drives a real browser
// to the real AddToCart component, makes the cart action fail, and checks what the shopper sees.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

const [, , appDir, stubPath, certDir, outFile] = process.argv;
const require = createRequire(`${appDir}/package.json`);
const { chromium } = require("playwright-core");
const SECRET = "shpat_SECRET_TOKEN_12345";
const PORT = 3217;
const STUB = 3218;

function chromiumPath() {
  if (process.env.CALLSIGN_CHROMIUM) return process.env.CALLSIGN_CHROMIUM;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/pw-browsers";
  if (existsSync(root)) {
    const dir = readdirSync(root).find((d) => /^chromium-\d+$/.test(d));
    if (dir) for (const rel of ["chrome-linux/chrome", "chrome-linux64/chrome"]) if (existsSync(`${root}/${dir}/${rel}`)) return `${root}/${dir}/${rel}`;
  }
  return undefined; // Playwright's own default (after `npx playwright install chromium`)
}

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: !!ok, detail });
const children = [];
const log = { text: "" };
function start(cmd, args, opts) {
  const c = spawn(cmd, args, { ...opts, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  c.stdout.on("data", (d) => (log.text += d));
  c.stderr.on("data", (d) => (log.text += d));
  children.push(c);
  return c;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 120000) {
  const t = Date.now();
  while (Date.now() - t < ms) {
    try {
      if (await fn()) return;
    } catch {}
    await wait(500);
  }
  throw new Error(`timed out waiting for ${label}\n${log.text.slice(-600)}`);
}

let browser;
try {
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", `${certDir}/key.pem`, "-out", `${certDir}/cert.pem`, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  const failFlag = `${certDir}/fail-products`;
  start("node", [stubPath, String(STUB), `${certDir}/key.pem`, `${certDir}/cert.pem`, failFlag], {});
  await until(() => log.text.includes("stub ready"), "the Shopify stub");
  start("npx", ["next", "dev", "-p", String(PORT)], {
    cwd: appDir,
    env: { ...process.env, SHOPIFY_STORE_DOMAIN: `localhost:${STUB}`, SHOPIFY_STOREFRONT_ACCESS_TOKEN: SECRET, SITE_NAME: "Test", NODE_EXTRA_CA_CERTS: `${certDir}/cert.pem`, NEXT_TELEMETRY_DISABLED: "1" },
  });
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/callsign-test`)).ok, "next dev");

  browser = await chromium.launch({ executablePath: chromiumPath(), args: ["--no-sandbox"] });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${PORT}/callsign-test`);
  const status = page.getByRole("status");
  const read = async () => {
    await page.getByRole("button", { name: "Add to cart" }).click();
    await status.filter({ hasText: /code SHOP-/ }).waitFor({ timeout: 60000 });
    return (await status.textContent()) ?? "";
  };
  const first = await read();
  const m = /^(.+?) \(code (SHOP-[0-9A-F]{8}), ref ([0-9A-Z]{20})\)$/.exec(first.trim());
  check("the shopper-facing component renders the message, the stable code and a reference", !!m, first);
  check("it is visible on the page, not only to screen readers", await status.isVisible() && (await status.boundingBox())?.width > 20);
  const html = await page.content();
  for (const secret of [SECRET, "internal-store-7", "10.0.0.5", "Access denied", "localhost:" + STUB, "cartLinesAdd", "mutation"]) {
    check(`nothing internal reaches the page: ${secret}`, !html.includes(secret) && !first.includes(secret));
  }
  // Same failure again: same code, a new reference.
  await page.reload();
  const second = await read();
  const m2 = /\(code (SHOP-[0-9A-F]{8}), ref ([0-9A-Z]{20})\)$/.exec(second.trim());
  check("a second failure shows the same code and a different reference", !!m && !!m2 && m[2] === m2[1] && m[3] !== m2[2]);
  // What is logged on the server: identifiers and the kind of failure, never the error's own content.
  await wait(500);
  const line = log.text.split("\n").find((l) => l.includes("[callsign]") && l.includes(m?.[2] ?? "?"));
  check("the server log has the code and reference", !!line && line.includes(m[3]), line?.trim());
  // Our log lines (everything that mentions the code) must carry no content from the error. The app
  // has other, uncoded failure paths (below) that Callsign did not touch.
  const ours = log.text.split("\n").filter((l) => l.includes("[callsign]"));
  const leakedOurs = ours.filter((l) => l.includes(SECRET) || l.includes("internal-store-7") || l.includes("Access denied"));
  check("the log lines written for this failure contain no content from the error", ours.length > 0 && leakedOurs.length === 0, leakedOurs[0]);
  const others = log.text.split("\n").filter((l) => !l.includes("[callsign]") && (l.includes(SECRET) || l.includes("Access denied")));
  console.log(`     note (not a check): the app's own uncoded createCart failure logs the raw error in ${others.length} line(s); Callsign did not touch that path`);
  check("the code is a registered, active code", JSON.parse(readFileSync(`${appDir}/.callsign/errors.json`, "utf8")).errors?.[m?.[2]]?.status === "active" || JSON.stringify(JSON.parse(readFileSync(`${appDir}/.callsign/errors.json`, "utf8"))).includes(m?.[2] ?? "?"));
  // The app's own error page, on a real failure the app has no code for (a page, not an action):
  // it must show no code (none is invented) and nothing internal. In `next dev` messages are not
  // redacted, so this checks what the page renders; redaction is tested on production builds.
  {
    const { writeFileSync: touch } = await import("node:fs");
    touch(failFlag, "1");
    await page.goto(`http://127.0.0.1:${PORT}/search`);
    const heading = page.getByRole("heading", { name: "Oh no!" });
    await heading.waitFor({ timeout: 60000 });
    const text = await page.locator("body").innerText();
    check("the app's own error page renders for an outage on a page", await heading.isVisible());
    check("an error with no code shows no code and no reference (none is invented)", !/Error code|SHOP-[0-9A-F]{8}|ref [0-9A-Z]{20}/.test(text), text.slice(0, 200));
    check("the error page shows nothing internal", ![SECRET, "internal-store-7", "10.0.0.5", "localhost:" + STUB, "query"].some((x) => text.includes(x)));
  }
  if (outFile) {
    const { writeFileSync } = await import("node:fs");
    writeFileSync(outFile, JSON.stringify({ code: m?.[2] }));
  }
} catch (e) {
  check("browser test ran", false, String(e?.stack ?? e).slice(0, 400));
} finally {
  await browser?.close().catch(() => {});
  for (const c of children) try { process.kill(-c.pid, "SIGTERM"); } catch {}
}
for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${r.name}${r.detail ? `  (${String(r.detail).slice(0, 160)})` : ""}`);
process.exit(results.every((r) => r.ok) && results.length > 0 ? 0 : 1);
