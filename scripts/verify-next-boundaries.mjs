#!/usr/bin/env node
// Production regression matrix for error codes reaching Next.js error boundaries.
//
// Next.js replaces server error messages with a generic one in production and sends the client only
// `error.digest`, but it keeps a digest that is already set on the error. Callsign relies on that
// (`identify` from @callsign/runtime/next sets one). That is not a documented guarantee, so this
// builds a real production app with the PACKED runtime, for a given Next.js version, and checks what
// every kind of error page actually receives.
//
//   node scripts/verify-next-boundaries.mjs --runtime release --next 16.5.1 [--browser-required]
//
//   --runtime   folder from `pnpm pack:release` (uses callsign-runtime-<version>.tgz)
//   --next      the Next.js version to build with (default 16.5.1)
//   --browser-required  fail instead of skipping the browser cases when no Chromium is found
//   --chromium  path of a Chromium/Chrome binary (or CALLSIGN_CHROMIUM)
//   --keep      keep the temporary directory
//
// HTTP cases run everywhere; browser cases (server actions, client-thrown errors) need Chromium.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const repoRoot = resolve(import.meta.dirname, "..");
const { values: args } = parseArgs({
  options: {
    runtime: { type: "string" },
    next: { type: "string", default: "16.5.1" },
    react: { type: "string", default: "19.3.1" },
    chromium: { type: "string" },
    "browser-required": { type: "boolean", default: false },
    keep: { type: "boolean", default: false },
  },
});
if (!args.runtime) fail("Pass --runtime <folder from `pnpm pack:release`>.");
const version = JSON.parse(readFileSync(join(repoRoot, "packages/runtime/package.json"), "utf8")).version;
const tarball = join(resolve(args.runtime), `callsign-runtime-${version}.tgz`);
if (!existsSync(tarball)) fail(`${tarball} not found. Run \`pnpm pack:release\` first.`);

const work = mkdtempSync(join(tmpdir(), "callsign-next-"));
const app = join(work, "app");
cpSync(join(repoRoot, "scripts/fixtures/next-boundaries"), app, { recursive: true });
let server;
let serverLog = "";
let failures = 0;
const rows = [];

function fail(msg) {
  console.error(msg);
  process.exit(1);
}
function check(name, ok, detail = "") {
  rows.push({ name, ok, detail });
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : `\n       ${detail}`}`);
  if (!ok) failures++;
}
const sh = (cmd, argv, opts = {}) => {
  const r = spawnSync(cmd, argv, { cwd: app, encoding: "utf8", shell: process.platform === "win32", ...opts });
  if (r.status !== 0) fail(`${cmd} ${argv.join(" ")} failed:\n${r.stdout}\n${r.stderr}`);
  return r;
};
const freePort = () =>
  new Promise((res) => {
    const srv = createServer().listen(0, () => {
      const { port } = srv.address();
      srv.close(() => res(port));
    });
  });
const decode = (s) =>
  s
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const info = (html) => {
  const m = /<pre id="info">([\s\S]*?)<\/pre>/.exec(html);
  return m ? JSON.parse(decode(m[1])) : null;
};
const walk = (dir) =>
  readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));
const REF = /^[0-9A-HJKMNP-TV-Z]{20}$/;

try {
  console.log(`Next.js ${args.next} production build, @callsign/runtime ${version} from ${tarball}\n`);
  writeFileSync(
    join(app, "package.json"),
    JSON.stringify(
      {
        name: "next-boundaries-fixture",
        private: true,
        version: "0.0.0",
        dependencies: {
          next: args.next,
          react: args.react,
          "react-dom": args.react,
          "@callsign/runtime": `file:${tarball}`,
          "playwright-core": "1.63.0",
        },
      },
      null,
      2,
    ),
  );
  // Next.js 14 needs a flag for instrumentation.js (onRequestError exists from 15 on).
  if (Number(args.next.split(".")[0]) <= 14)
    writeFileSync(join(app, "next.config.js"), "module.exports = { experimental: { instrumentationHook: true } };\n");
  sh("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"]);
  const installed = JSON.parse(readFileSync(join(app, "node_modules/next/package.json"), "utf8")).version;
  sh("node", [join(app, "node_modules/next/dist/bin/next"), "build"], {
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  });

  const port = await freePort();
  server = spawn(process.execPath, [join(app, "node_modules/next/dist/bin/next"), "start", "-p", String(port)], {
    cwd: app,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  for (let i = 0; i < 60; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/u/next`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const base = `http://127.0.0.1:${port}`;
  const get = async (path, headers = {}) => {
    const res = await fetch(base + path, { headers });
    const html = await res.text();
    return { status: res.status, html, info: info(html) };
  };
  const noSecret = (html, ...secrets) => secrets.every((s) => !html.includes(s));
  console.log(`(installed Next.js ${installed})\n`);

  // -- the browser (a custom error.js renders in the browser, so its content is read there) -------
  const chromium =
    args.chromium ||
    process.env.CALLSIGN_CHROMIUM ||
    ["/opt/pw-browsers/chromium", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
      (p) => existsSync(p),
    );
  if (!chromium && args["browser-required"]) fail("No Chromium found (set CALLSIGN_CHROMIUM or --chromium).");
  let browser = null;
  if (chromium) {
    const { chromium: pw } = await import(join(app, "node_modules/playwright-core/index.mjs"));
    browser = await pw.launch({ executablePath: chromium, args: ["--no-sandbox"] });
  } else console.log("SKIP every case that renders a custom error page: no Chromium found\n");
  /** Opens a page in a fresh context and returns what the boundary rendered: { status, info }. */
  const seen = async (path, headers = {}) => {
    const context = await browser.newContext({ extraHTTPHeaders: headers });
    const page = await context.newPage();
    const res = await page.goto(base + path);
    let value = null;
    try {
      await page.waitForSelector("#info:not(:empty)", { timeout: 10_000 });
      value = JSON.parse(await page.locator("#info").first().textContent());
    } catch {
      // no boundary content
    }
    await context.close();
    return { status: res.status(), info: value };
  };

  if (browser) {
    // -- server errors, rendered by an error.js boundary -----------------------------------------
    let r = await get("/t/next");
    let b = await seen("/t/next");
    check(
      "server error from identify (/next): the page gets the code and an incident id",
      b.status === 500 &&
        b.info?.code === "APP-AAAAAAA3" &&
        REF.test(b.info?.incidentId ?? "") &&
        b.info?.reference === b.info?.incidentId,
      JSON.stringify(b.info),
    );
    check(
      "  its message is redacted and no secret reaches the HTML",
      noSecret(r.html, "hunter2", "next secret") && !/secret/.test(b.info?.message ?? ""),
      JSON.stringify(b.info),
    );

    r = await get("/t/cause");
    b = await seen("/t/cause");
    check(
      "server error with the code only in its cause, wrapped by withExposedErrorCode: code and incident id",
      b.info?.code === "APP-AAAAAAA4" && REF.test(b.info?.incidentId ?? "") && b.info?.reference === b.info?.incidentId,
      JSON.stringify(b.info),
    );
    check(
      "  no secret reaches the HTML",
      noSecret(r.html, "hunter2", "wrapper secret", "inner secret") && !/secret/.test(b.info?.message ?? ""),
    );

    r = await get("/t/uncoded");
    b = await seen("/t/uncoded");
    check(
      "server error with no code: no code is invented, only Next.js's own digest",
      b.info?.code === null &&
        b.info?.incidentId === null &&
        b.info?.reference === null &&
        /^\d+$/.test(b.info?.digest ?? ""),
      JSON.stringify(b.info),
    );
    check(
      "  no secret reaches the HTML",
      noSecret(r.html, "hunter2", "uncoded secret") && !/secret/.test(b.info?.message ?? ""),
    );

    b = await seen("/t/core");
    check(
      "LIMIT: identify from the core entry on a server error loses the code (Next.js hash only)",
      b.info?.code === null && /^\d+$/.test(b.info?.digest ?? ""),
      JSON.stringify(b.info),
    );

    b = await seen("/t/preset");
    check(
      "an error that already has a digest keeps it, and no code is claimed from it",
      b.info?.digest === "CUSTOM-DIGEST" && b.info?.code === null,
      JSON.stringify(b.info),
    );

    b = await seen("/t/badcode");
    check(
      "a value that is not a canonical code is never published as one (Next.js hash only)",
      b.info?.code === null &&
        b.info?.incidentId === null &&
        b.info?.reference === null &&
        /^\d+$/.test(b.info?.digest ?? ""),
      JSON.stringify(b.info),
    );
  }
  const r0 = await get("/t/notfound");
  check("notFound() stays a 404 and carries no Callsign code", r0.status === 404 && !/APP-[0-9A-F]{8}/.test(r0.html));

  // -- no error.js: Next.js's own production error page ------------------------------------------
  const r = await get("/u/next");
  check(
    "default error page (no error.js): shows the digest, which carries the code",
    r.status === 500 &&
      /APP-AAAAAAA6:[0-9A-HJKMNP-TV-Z]{20}/.test(r.html) &&
      noSecret(r.html, "hunter2", "default page secret"),
  );

  // -- root layout failure: global-error.js ------------------------------------------------------
  const layoutHtml = (await get("/t/uncoded", { "x-fail-layout": "1" })).html;
  if (browser) {
    const b = await seen("/t/uncoded", { "x-fail-layout": "1" });
    check(
      "root layout failure rendered by global-error.js: code and incident id",
      b.info?.code === "APP-AAAAAAA1" && REF.test(b.info?.incidentId ?? "") && b.info?.reference === b.info?.incidentId,
      JSON.stringify(b.info),
    );
  }
  check(
    "  no secret reaches the HTML of a root layout failure",
    noSecret(layoutHtml, "sk_live_LAYOUT", "layout secret"),
  );

  // -- deduplication, logging --------------------------------------------------------------------
  const refs = [];
  const reps = browser ? 3 : 0;
  for (let i = 0; i < reps; i++) refs.push((await seen("/t/next")).info?.incidentId);
  check(
    "every occurrence gets its own incident id, with the same code",
    browser === null || (new Set(refs).size === 3 && refs.every((x) => REF.test(x ?? ""))),
    refs.join(", "),
  );
  await new Promise((res) => setTimeout(res, 500));
  check(
    "Next.js's own error log line prints each occurrence's digest, which carries the code",
    refs.length === 0 || refs.every((x) => serverLog.includes(`digest: 'APP-AAAAAAA3:${x}'`)),
    `${refs.length} occurrences`,
  );
  if (Number(args.next.split(".")[0]) >= 15) {
    // onRequestError exists from Next.js 15.
    const logged = [...serverLog.matchAll(/\[callsign\] (APP-AAAAAAA3) incident=(\S+)/g)].map((m) => m[2]);
    check(
      "the onRequestError hook logs each occurrence once, by its incident id, with the code",
      refs.every((x) => logged.includes(x)) && new Set(logged).size === logged.length,
      `${logged.length} log lines`,
    );
  }
  check(
    "the server log never prints the digest of a Callsign error as a bare hash",
    !/digest: '\d+'[\s\S]{0,40}APP-AAAAAAA3/.test(serverLog),
  );

  // -- client bundle -----------------------------------------------------------------------------
  const chunks = walk(join(app, ".next/static")).filter((f) => f.endsWith(".js"));
  const bundled = chunks.map((f) => readFileSync(f, "utf8")).join("\n");
  check(
    "client bundles carry no server code from the runtime (no problem+json response helpers)",
    !bundled.includes("application/problem+json") && !bundled.includes("onRequestError"),
    `${chunks.length} chunks`,
  );

  // -- browser cases -----------------------------------------------------------------------------
  if (browser) {
    const page = await browser.newPage();
    const show = async () => {
      await page.waitForSelector("#info:not(:empty)", { timeout: 10_000 });
      return JSON.parse(await page.locator("#info").first().textContent());
    };
    await page.goto(`${base}/t/action-form`);
    await page.click("#go");
    let i = await show();
    check(
      "browser: server action that throws, submitted by a form: boundary gets code and incident id",
      i.code === "APP-AAAAAAA7" &&
        REF.test(i.incidentId ?? "") &&
        i.reference === i.incidentId &&
        !i.message.includes("secret"),
      JSON.stringify(i),
    );

    await page.goto(`${base}/t/action-try`);
    await page.click("#go");
    i = await show();
    check(
      "browser: the same action awaited in try/catch: the caught error carries code and incident id",
      i.code === "APP-AAAAAAA7" &&
        REF.test(i.incidentId ?? "") &&
        i.reference === i.incidentId &&
        !i.message.includes("secret"),
      JSON.stringify(i),
    );

    await page.goto(`${base}/t/client`);
    await page.click("#go");
    i = await show();
    check(
      "browser: an error thrown in the browser keeps its code on the error object",
      i.code === "APP-AAAAAAA8" && i.incidentId === null && i.reference === null,
      JSON.stringify(i),
    );
    await browser.close();
  }
} finally {
  server?.kill();
  if (!args.keep) rmSync(work, { recursive: true, force: true });
  else console.log(`\nKept ${work}`);
}
console.log(failures === 0 ? `\nAll ${rows.length} checks passed.` : `\n${failures} of ${rows.length} checks failed.`);
process.exit(failures === 0 ? 0 : 1);
