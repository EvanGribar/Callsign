import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { scanFailures, scanFailureSource, type FailureSite } from "../src/failures.js";
import { scanSummary } from "../src/project.js";
import { fixture, type Fixture } from "./helpers.js";

const cliVersion = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

const scan = (source: string, file = "src/a.ts") => scanFailureSource(file, source);
const only = (source: string, file?: string): FailureSite => {
  const { sites } = scan(source, file);
  expect(sites).toHaveLength(1);
  return sites[0]!;
};
const brief = (s: FailureSite) => [s.pattern, s.handling, s.classification, s.dependency];

describe("failure sites: catch blocks", () => {
  it("an empty catch around a parse probe is an expected outcome", () => {
    const s = only(`function f(x: string) { try { return JSON.parse(x); } catch {} return null; }`);
    expect(brief(s)).toEqual(["catch-block", "empty", "expected-outcome", "probe"]);
    expect(s.confidence).toBe("high");
  });

  it("a default value around an outgoing request is a failure candidate", () => {
    const s = only(`async function save() { try { await api.post("/x", {}); return true; } catch (e) { return false; } }`);
    expect(brief(s)).toEqual(["catch-block", "default-value", "failure-candidate", "network"]);
    expect(s.guarded).toBe("api.post");
    expect(s.symbol).toBe("save");
  });

  it("logging and carrying on around a database call is a candidate, and says it is already logged", () => {
    const s = only(`async function f() { try { await prisma.user.update({}); } catch (e) { console.error(e); } }`);
    expect(brief(s)).toEqual(["catch-block", "log-only", "failure-candidate", "database"]);
    expect(s.evidence).toContain("logs-error");
    expect(s.confidence).toBe("medium");
    expect(s.reasons.join(" ")).toContain("already visible in logs");
  });

  it("a server action that returns a message from a catch is a reportable failure, around any call", () => {
    const s = only(`
      "use server";
      export async function addItem(id: string) {
        try { await addToCart(id); } catch (e) { return "Error adding item to cart"; }
      }`);
    expect(s.classification).toBe("failure-candidate");
    expect(s.priority).toBe("primary");
    expect(s.confidence).toBe("low");
    expect(s.evidence).toContain("returns-message");
    expect(s.reasons.join(" ")).toContain("not verified");
  });

  it("a function-level 'use server' counts, and an object with an error counts as a message", () => {
    const s = only(`async function f() { "use server"; try { await db.save(1); } catch (e) { return { error: "Could not save" }; } }`);
    expect(s.classification).toBe("failure-candidate");
    expect(s.confidence).toBe("medium");
    expect(s.evidence).toContain("returns-message");
  });

  it("returning a string is not enough on its own: outside a server action nothing changes", () => {
    const s = only(`export async function addItem(id: string) { try { await addToCart(id); } catch (e) { return "Error adding item to cart"; } }`);
    expect(s.evidence).not.toContain("returns-message");
    expect(s.classification).toBe("expected-outcome"); // unknown call, default value: the old rule
  });

  it("an empty string is not a message", () => {
    const s = only(`async function f() { "use server"; try { await db.save(1); } catch (e) { return ""; } }`);
    expect(s.evidence).not.toContain("returns-message");
  });

  it("a validation-sounding call lowers the priority but is not assumed to be expected", () => {
    const s = only(`async function f(input: unknown) { "use server"; try { schema.parse(input); } catch (e) { return "Please enter a valid email"; } }`);
    expect(s.classification).toBe("failure-candidate");
    expect(s.priority).toBe("secondary");
    expect(s.reasons.join(" ")).toContain("may be input validation");
    const probe = only(`async function f(raw: string) { "use server"; try { return JSON.parse(raw); } catch (e) { return "Not valid JSON"; } }`);
    expect(probe.classification).toBe("expected-outcome");
  });

  it("a documented intentional fallback with a message stays expected", () => {
    const s = only(`
      "use server";
      // The preview is optional: it is fine to show a note when it fails.
      async function f() { try { await loadPreview(); } catch (e) { return "Preview unavailable"; } }`);
    expect(s.classification).toBe("expected-outcome");
  });

  it("lists surfaced failures as secondary candidates and ignores bare rethrows", () => {
    const r = scan(`
      async function a() { try { await fetch("/x"); } catch (e) { throw new Error("wrapped"); } }
      async function b() { try { await fetch("/x"); } catch (e) { Sentry.captureException(e); } }
      async function c() { try { await fetch("/x"); } catch (e) { throw e; } }
      async function d() { try { await fetch("/x"); } catch (e) { setState({ error: e }); retry(); } }
    `);
    expect(r.sites.map((s) => [s.handling, s.priority, s.confidence])).toEqual([
      ["surfaced", "secondary", "low"],
      ["surfaced", "secondary", "low"],
    ]);
    expect(r.counts.catchBlocks).toBe(4);
    expect(r.counts.handledCatches).toBe(4);
  });

  it("marks swallowed failures primary", () => {
    const a = only(`function f() { api.post("/x").catch(() => {}); }`);
    expect(a.priority).toBe("primary");
  });

  it("follows promise .catch handlers", () => {
    const a = only(`function f() { api.post("/x").catch(() => {}); }`);
    expect(brief(a)).toEqual(["catch-block", "empty", "failure-candidate", "network"]);
    const b = only(`function f() { stripe.charges.create({}).catch(console.error); }`);
    expect(brief(b)).toEqual(["catch-block", "log-only", "failure-candidate", "payment"]);
  });

  it("treats a failed read answered with a default as expected, but not a failed write", () => {
    const read = only(`async function f() { try { return await fetch("/x"); } catch { return null; } }`);
    expect(read.classification).toBe("expected-outcome");
    expect(read.reasons.join(" ")).toContain("failed read");
    const write = only(`async function f() { try { await prisma.user.update({}); } catch { return null; } }`);
    expect(write.classification).toBe("failure-candidate");
  });

  it("accepts documentation at the top of the file only when it names the function", () => {
    const named = only(`// loadThing returns null if it can't load.
// The page works without it.
export async function loadThing() { try { await prisma.thing.update({}); } catch { return null; } }`);
    expect(named.classification).toBe("expected-outcome");
    expect(named.evidence).toContain("author-comment");
    const other = only(`// loadThing returns null if it can't load.
export async function loadThing() { return null; }
const a = 1;
const b = 2;
const c = 3;
export async function save() { try { await prisma.thing.update({}); } catch { return null; } }`);
    expect(other.symbol).toBe("save");
    expect(other.classification).toBe("failure-candidate");
  });

  it("treats a documented fallback as an expected outcome", () => {
    const s = only(`async function f() {
      try { return await api.post("/x"); } catch {
        // best effort: the page works without it
        return null;
      }
    }`);
    expect(s.classification).toBe("expected-outcome");
    expect(s.evidence).toContain("author-comment");
  });

  it("treats a predicate that answers false as expected", () => {
    const s = only(`async function isReachable(url: string) { try { await fetch(url); return true; } catch { return false; } }`);
    expect(s.classification).toBe("expected-outcome");
  });

  it("treats a failed cleanup as expected", () => {
    const s = only(`async function f(p: string) { try { await fs.promises.unlink(p); } catch (e) { logger.warn("x", e); } }`);
    expect(s.classification).toBe("expected-outcome");
    expect(s.reasons.join(" ")).toContain("cleanup");
  });

  it("separates unknown calls: log-only is a candidate, a silent default is expected", () => {
    const logged = only(`async function f() { try { await this.service.run(); } catch (e) { logger.error(e); } }`);
    expect(brief(logged)).toEqual(["catch-block", "log-only", "failure-candidate", "unknown"]);
    const silent = only(`function f(x: string) { try { return decode(x); } catch { return null; } }`);
    expect(brief(silent)).toEqual(["catch-block", "default-value", "expected-outcome", "unknown"]);
  });

  it("honors callsign-ignore and counts it", () => {
    const r = scan(`async function f() {
      // callsign-ignore
      try { await fetch("/x"); } catch { }
    }`);
    expect(r.sites).toEqual([]);
    expect(r.counts.ignored).toBe(1);
  });

  it("callsign-ignore still applies when another comment sits on the line above it", () => {
    const r = scan(`async function f() {
      // the handler below is deliberate
      // callsign-ignore
      try { await fetch("/x"); } catch { }
    }`);
    expect(r.sites).toEqual([]);
    expect(r.counts.ignored).toBe(1);
  });

  it("callsign-ignore above a multi-line try suppresses its catch block", () => {
    const r = scan(`async function f() {
      // callsign-ignore: best effort
      try {
        await fetch("/x");
      } catch (e) {
        console.error(e);
      }
    }`);
    expect(r.sites).toEqual([]);
    expect(r.counts.ignored).toBe(1);
    // without the directive the same code is reported
    expect(scan(`async function f() {
      try {
        await fetch("/x");
      } catch (e) {
        console.error(e);
      }
    }`).sites).toHaveLength(1);
  });
});

describe("failure sites: 5xx responses from NextResponse", () => {
  it("reports new NextResponse(body, { status: 500 }) like new Response", () => {
    for (const ctor of ["Response", "NextResponse"]) {
      const s = only(`export async function GET() { return new ${ctor}("boom", { status: 500 }); }`, "src/route.ts");
      expect(s.pattern).toBe("server-5xx-response");
    }
    expect(scan(`export async function GET() { return new NextResponse("ok", { status: 200 }); }`, "src/route.ts").sites).toEqual([]);
  });
});

describe("failure sites: failed HTTP requests", () => {
  it("reports a not-ok response answered with a default", () => {
    const s = only(`async function f() { const res = await fetch("/x"); if (!res.ok) return null; return res.json(); }`);
    expect(brief(s)).toEqual(["failed-http-request", "not-ok-branch", "failure-candidate", "network"]);
  });

  it("reports the ternary form", () => {
    const s = only(`async function f() { const res = await fetch("/x"); return res.ok ? await res.json() : null; }`);
    expect(s.pattern).toBe("failed-http-request");
  });

  it("does not report not-ok branches that throw, or that show the user a message or return a failure result", () => {
    const r = scan(`
      async function a() { const res = await fetch("/x"); if (!res.ok) throw new Error("bad"); }
      async function b() { const res = await fetch("/x"); if (!res.ok) { toast.error("Failed"); return; } }
      async function c() { const res = await fetch("/x"); if (!res.ok) { return { success: false, error: "nope" }; } }
    `);
    expect(r.sites).toEqual([]);
    expect(r.counts.throwingHttpChecks).toBe(1);
  });

  it("treats a wrapper that passes the response through as expected", () => {
    const s = only(`async function request(url: string) {
      const response = await fetch(url);
      if (!response.ok) { logger.debug("failed", response.status); }
      return response;
    }`);
    expect(s.classification).toBe("expected-outcome");
  });

  it("ignores .ok on things that are not responses", () => {
    expect(scan(`function f(result) { if (!result.ok) return null; return result.value; }`).sites).toEqual([]);
  });

  it("reports an ok-check inside a swallowing try block once", () => {
    const r = scan(`async function f() {
      try { const res = await fetch("/x"); if (!res.ok) return null; return await res.json(); } catch { return null; }
    }`);
    expect(r.sites).toHaveLength(1);
    expect(r.sites[0]!.pattern).toBe("catch-block");
    expect(r.sites[0]!.reasons.join(" ")).toContain("also checks");
  });

  it("preserves an ok-check inside an ignored try block without corrupting an earlier catch site", () => {
    const r = scan(`async function f() {
      try {
        await stripe.charges.create({});
      } catch (e) {
        console.error(e);
      }
      // callsign-ignore
      try {
        const res = await fetch("/a");
        if (!res.ok) return null;
        return await res.json();
      } catch {
        return null;
      }
    }`);
    expect(r.counts.ignored).toBe(1);
    expect(r.sites).toHaveLength(2);
    expect(r.sites[0]!.pattern).toBe("catch-block");
    expect(r.sites[0]!.guarded).toBe("stripe.charges.create");
    expect(r.sites[0]!.reasons.join(" ")).not.toContain("also checks");
    expect(r.sites[1]!.pattern).toBe("failed-http-request");
    expect(r.sites[1]!.guarded).toBe("res");
  });

  it("preserves an ok-check when callsign-ignore sits above the catch clause", () => {
    const r = scan(`async function f() {
      try {
        await stripe.charges.create({});
      } catch (e) {
        console.error(e);
      }
      try {
        const res = await fetch("/a");
        if (!res.ok) return null;
        return await res.json();
      }
      // callsign-ignore
      catch {
        return null;
      }
    }`);
    expect(r.counts.ignored).toBe(1);
    expect(r.sites).toHaveLength(2);
    expect(r.sites[0]!.pattern).toBe("catch-block");
    expect(r.sites[0]!.reasons.join(" ")).not.toContain("also checks");
    expect(r.sites[1]!.pattern).toBe("failed-http-request");
  });
});

describe("failure sites: server 5xx responses", () => {
  it("finds 5xx responses in the common frameworks", () => {
    const r = scan(`
      app.get("/a", (req, res) => { res.status(500).json({ error: "x" }); });
      export async function GET() { return NextResponse.json({ error: "x" }, { status: 503 }); }
      export async function POST() { return new Response("x", { status: 502 }); }
      app.get("/b", (c) => c.json({ error: "x" }, 500));
      app.use(async (ctx) => { ctx.status = 500; });
      app.get("/c", (_req, reply) => reply.code(500).send());
    `);
    expect(r.sites.map((s) => s.pattern)).toEqual(Array(6).fill("server-5xx-response"));
    expect(r.sites.every((s) => s.classification === "failure-candidate")).toBe(true);
  });

  it("does not report 4xx responses", () => {
    expect(scan(`app.get("/a", (req, res) => { res.status(404).json({}); res.status(422).json({}); res.sendStatus(401); });`).sites).toEqual([]);
  });

  it("says what failed when the response is in a catch block", () => {
    const s = only(`export async function GET() {
      try { await stripe.invoices.list({}); } catch (e) { console.error(e); return NextResponse.json({ error: "x" }, { status: 500 }); }
    }`);
    expect(s.guarded).toBe("stripe.invoices.list");
    expect(s.dependency).toBe("payment");
    expect(s.evidence).toContain("logs-error");
  });

  it("treats central error handlers and health checks as expected outcomes", () => {
    const handler = only(`app.use((err, req, res, next) => { res.status(500).json({ error: "x" }); });`);
    expect(handler.classification).toBe("expected-outcome");
    const honoHandler = only(`app.onError((err, c) => c.json({ error: "x" }, 500));`);
    expect(honoHandler.classification).toBe("expected-outcome");
    const health = only(`export async function GET() { try { await db.ping(); return Response.json({ ok: true }); } catch { return Response.json({ ok: false }, { status: 503 }); } }`, "src/app/api/health/route.ts");
    expect(health.classification).toBe("expected-outcome");
  });
});

describe("scan --failures", () => {
  let f: Fixture;
  afterEach(() => f?.cleanup());

  const files = {
    "src/load.ts": `export async function load() { try { return await (await fetch("/x")).json(); } catch { return null; } }\n`,
    "src/parse.ts": `export function parse(s: string) { try { return JSON.parse(s); } catch { return null; } }\n`,
    "src/load.test.ts": `export async function t() { try { await fetch("/x"); } catch {} }\n`,
  };

  it("adds a failures report and leaves the rest of scan --json as it was", async () => {
    f = fixture(files);
    const plain = await f.cli("scan", "--json");
    expect(plain.json.failures).toBeUndefined();
    const withFailures = await f.cli("scan", "--failures", "--json");
    const { failures, ...rest } = withFailures.json;
    expect(rest).toEqual(plain.json);
    expect(failures.summary).toMatchObject({ failureCandidates: 1, expectedOutcomes: 1, filesAnalyzed: 2 });
    expect(failures.sites.map((s: FailureSite) => [s.file, s.classification])).toEqual([
      ["src/load.ts", "failure-candidate"],
      ["src/parse.ts", "expected-outcome"],
    ]);
  });

  it("is report only: check and the registry are unaffected, and no file changes", async () => {
    f = fixture(files);
    const before = f.read("src/load.ts");
    const r = await f.cli("scan", "--failures");
    expect(r.code).toBe(0);
    expect(r.out).toContain("1 candidates, 1 expected outcomes");
    expect(r.out).toContain("1 expected outcomes not listed");
    expect(r.out).toContain("callsign annotate --plan");
    expect(f.read("src/load.ts")).toBe(before);
    const check = await f.cli("check", "--json");
    expect(check.json.ok).toBe(true);
  });

  it("omits annotate --plan hint when there are no primary failure candidates", async () => {
    f = fixture({ "src/parse.ts": files["src/parse.ts"] });
    const r = await f.cli("scan", "--failures");
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("callsign annotate --plan");
  });

  it("lists expected outcomes only on request", async () => {
    f = fixture(files);
    const r = await f.cli("scan", "--failures", "--expected");
    expect(r.out).toContain("Expected outcomes (no code needed):");
    expect(r.out).toContain("src/parse.ts");
  });

  it("rejects --expected without --failures", async () => {
    f = fixture(files);
    const r = await f.cli("scan", "--expected");
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("--expected needs --failures");
  });

  it("reads and parses each file once and matches standalone scanSummary + scanFailures byte for byte", async () => {
    f = fixture({
      ...files,
      "src/err.ts": `export function fail() { throw new Error("boom"); }\n`,
      "src/http.ts": `export async function go() { const res = await fetch("/x"); if (!res.ok) return null; return res.json(); }\n`,
      "src/broken.ts": `export function broken( {\n`,
    });
    const loaded = loadConfig(f.root);
    const expectedSummary = await scanSummary(loaded);
    const expectedFailures = await scanFailures(loaded);
    const expectedJson = JSON.stringify(
      { schemaVersion: 1, cliVersion, command: "scan", ok: expectedSummary.problems.length === 0, ...expectedSummary, failures: expectedFailures },
      null,
      2,
    );

    const babel = await import("@babel/parser");
    const fsPromises = await import("node:fs/promises");
    const counts = { parse: 0, readFile: 0 };
    vi.resetModules();
    vi.doMock("@babel/parser", () => ({
      ...babel,
      parse: (...a: Parameters<typeof babel.parse>) => {
        counts.parse++;
        return babel.parse(...a);
      },
    }));
    vi.doMock("node:fs/promises", () => ({
      ...fsPromises,
      readFile: (...a: Parameters<typeof fsPromises.readFile>) => {
        counts.readFile++;
        return fsPromises.readFile(...a);
      },
    }));
    try {
      const { run } = await import("../src/cli.js");
      const out: string[] = [];
      const err: string[] = [];
      const code = await run(["--cwd", f.root, "scan", "--failures", "--json"], {
        out: (line: string) => out.push(line),
        err: (line: string) => err.push(line),
      });
      expect(code).toBe(1); // broken.ts has a parse error
      expect(err).toEqual([]);
      expect(out.join("\n")).toBe(expectedJson);
      // 6 TS files total (including load.test.ts and broken.ts): each read and parsed exactly once.
      expect(counts.readFile).toBe(6);
      expect(counts.parse).toBe(6);
    } finally {
      vi.doUnmock("@babel/parser");
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  });
});

describe("failure sites: parse-and-skip and hidden send failures (issues 319 and 320)", () => {
  it("a parse that skips bad input is an expected outcome", () => {
    const s = only(`function f(x: string) { try { const u = new URL(x); return { host: u.host, short: build(u) }; } catch { console.error("skipping", x); return null; } }`);
    expect(s.classification).toBe("expected-outcome");
  });

  it("a parse followed by awaited work is still a candidate", () => {
    const s = only(`async function f(x: string) { try { const u = new URL(x); await publish(u); } catch (e) { console.error(e); return null; } }`);
    expect(s.classification).toBe("failure-candidate");
  });

  it("a parse followed by work that is not just building a value is still a candidate", () => {
    const s = only(`function f(b: string) { try { const e = JSON.parse(b); billing.markPaid(e.id); shipOrder(e.order); } catch (e) { console.error(e); return null; } }`);
    expect(s.classification).toBe("failure-candidate");
  });

  it("a webhook sender that answers false is a candidate", () => {
    const s = only(`async function f(d: unknown) { try { await sendWebhooks(d); return true; } catch { return false; } }`);
    expect(brief(s)).toEqual(["catch-block", "default-value", "failure-candidate", "messaging"]);
  });

  it("a logged failure answered with a stand-in response is a candidate", () => {
    const s = only(`async function f(e: unknown) { try { await handle(e); } catch { const response = new Response("failed"); waitUntil(captureWebhookLog({ response })); return response; } }`);
    expect(brief(s).slice(0, 3)).toEqual(["catch-block", "log-only", "failure-candidate"]);
  });
});
