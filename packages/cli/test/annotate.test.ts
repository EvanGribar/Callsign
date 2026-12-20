import { afterEach, describe, expect, it, vi } from "vitest";
import { fixture, type Fixture } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

let fx: Fixture;
afterEach(() => fx?.cleanup());

const PLAN = ".callsign/annotation-plan.json";
const SRC = `import Stripe from "stripe";
const stripe = new Stripe("k");

export async function syncInvoices() {
  try {
    await stripe.invoices.list();
  } catch (err) {
    console.log("sync failed", err);
    return [];
  }
}
`;

const plan = () => JSON.parse(fx.read(PLAN));
const decide = (fn: (e: any) => void) => {
  const p = plan();
  p.entries.forEach(fn);
  fx.write(PLAN, JSON.stringify(p));
};

describe("callsign annotate", () => {
  it("plans without touching source, and lists candidates as pending", async () => {
    fx = fixture({ "src/a.ts": SRC });
    const r = await fx.cli("annotate", "--plan", "--json");
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ mode: "plan", entries: 1, pending: 1 });
    expect(fx.read("src/a.ts")).toBe(SRC);
    const e = plan().entries[0];
    expect(e).toMatchObject({ file: "src/a.ts", decision: "pending", intent: "unspecified", pattern: "catch-block" });
    expect(e.label.length).toBeGreaterThan(0);
  });

  it("applies only accepted entries, dry run first, then generate assigns a code", async () => {
    fx = fixture({ "src/a.ts": SRC });
    await fx.cli("annotate", "--plan");
    const empty = await fx.cli("annotate", "--apply", "--json");
    expect(empty.code).toBe(0);
    expect(empty.json.ok).toBe(true);
    expect(empty.json.outcomes).toEqual([]);
    decide((e) => {
      e.decision = "accept";
      e.label = "Invoice sync could not reach Stripe";
    });
    const preview = await fx.cli("annotate", "--apply", "--dry-run", "--json");
    expect(preview.code).toBe(0);
    expect(preview.json.ok).toBe(true);
    expect(preview.json.dryRun).toBe(true);
    expect(preview.json.write).toBe(false);
    expect(preview.json.outcomes[0].status).toBe("would-annotate");
    expect(fx.read("src/a.ts")).toBe(SRC);
    const w = await fx.cli("annotate", "--apply", "--json");
    expect(w.code).toBe(0);
    expect(w.json.ok).toBe(true);
    expect(w.json.write).toBe(true);
    expect(w.json.dryRun).toBe(false);
    expect(w.json.outcomes[0].status).toBe("annotated");
    expect(fx.read("src/a.ts")).toContain(
      "  } catch (err) {\n    // callsign:failure Invoice sync could not reach Stripe\n    console.log",
    );
    const gen = await fx.cli("generate", "--json");
    expect(gen.json.assigned[0]).toMatchObject({ type: "failure-site", symbol: "syncInvoices" });
    // re-applying the same plan skips the already-changed/marked file and exits 1
    const reapply = await fx.cli("annotate", "--apply", "--json");
    expect(reapply.code).toBe(1);
    expect(reapply.json.ok).toBe(false);
    expect(reapply.json.outcomes.every((o: any) => o.status === "skipped")).toBe(true);
    // already marked: a second plan has nothing left, and a second apply has nothing to do
    const again = await fx.cli("annotate", "--plan", "--json");
    expect(again.json.alreadyMarked).toBe(1);
    const second = await fx.cli("annotate", "--apply", "--json");
    expect(second.code).toBe(0);
    expect(second.json.ok).toBe(true);
    expect(second.json.outcomes).toEqual([]);
  });

  it("never writes rejected or pending entries, and remembers rejections", async () => {
    fx = fixture({ "src/a.ts": SRC });
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "reject";
      e.note = "optional";
    });
    await fx.cli("annotate", "--apply", "--write");
    expect(fx.read("src/a.ts")).toBe(SRC);
    const re = await fx.cli("annotate", "--plan", "--json");
    expect(re.json.rejected).toBe(1);
    expect(plan().entries[0]).toMatchObject({ decision: "reject", note: "optional" });
  });

  it("refuses a file that changed since the plan, and unsafe labels are cleaned", async () => {
    fx = fixture({ "src/a.ts": SRC });
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      e.label = "bad */ label\nsecond line";
    });
    fx.write("src/a.ts", `// edited\n${SRC}`);
    const stale = await fx.cli("annotate", "--apply", "--json");
    expect(stale.code).toBe(1);
    expect(stale.json.ok).toBe(false);
    expect(stale.json.outcomes[0].status).toBe("skipped");
    expect(stale.json.outcomes[0].reason).toMatch(/changed since/);
    fx.write("src/a.ts", SRC);
    const ok = await fx.cli("annotate", "--apply", "--json");
    expect(ok.code).toBe(0);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.outcomes[0].status).toBe("annotated");
    expect(fx.read("src/a.ts")).toContain("// callsign:failure bad label second line\n");
  });

  it("rejects plan paths outside the project and malformed plans", async () => {
    fx = fixture({ "src/a.ts": SRC });
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      e.file = "../outside.ts";
    });
    const r = await fx.cli("annotate", "--apply", "--json");
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    expect(r.json.outcomes[0].status).toBe("skipped");
    fx.write(PLAN, "{}");
    const bad = await fx.cli("annotate", "--apply", "--json");
    expect(bad.code).toBe(2);
    expect((await fx.cli("annotate", "--json")).code).toBe(2);
  });

  it("annotates a 5xx response above its statement", async () => {
    fx = fixture({
      "src/h.ts": `export function handler(req: any, res: any) {\n  try {\n    run();\n  } catch (e) {\n    res.status(500).json({ error: "x" });\n  }\n}\nfunction run() {}\n`,
    });
    await fx.cli("annotate", "--plan");
    const p = plan();
    const e = p.entries.find((x: any) => x.pattern === "server-5xx-response");
    expect(e).toBeTruthy();
    e.decision = "accept";
    fx.write(PLAN, JSON.stringify(p));
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes.some((o: any) => o.status === "annotated")).toBe(true);
    expect(fx.read("src/h.ts")).toMatch(/\n\s*\/\/ callsign:failure .*\n\s*res\.status\(500\)/);
  });

  it("does not carry an accepted decision onto code that changed", async () => {
    fx = fixture({ "src/a.ts": SRC });
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      e.label = "Invoice sync could not reach Stripe";
    });
    // same function and call, but the handler's code changed: needs a fresh review
    fx.write("src/a.ts", SRC.replace('"sync failed"', '"sync failed, data may be stale"'));
    const re = await fx.cli("annotate", "--plan", "--json");
    expect(re.json.accepted).toBe(0);
    expect(plan().entries[0]).toMatchObject({ decision: "pending" });
    expect(plan().entries[0].note).toMatch(/changed since/);
    // unchanged code keeps its decision
    decide((e) => (e.decision = "accept"));
    fx.write("src/a.ts", `// header\n${fx.read("src/a.ts")}`);
    const same = await fx.cli("annotate", "--plan", "--json");
    expect(same.json.accepted).toBe(1);
  });

  it("is idempotent for a statement annotation: applying, replanning and applying again adds one mark", async () => {
    const src = `export function handler(req: any, res: any) {\n  try {\n    run();\n  } catch (e) {\n    res.status(500).json({ error: "x" });\n  }\n}\nfunction run() {}\n`;
    fx = fixture({ "src/h.ts": src });
    await fx.cli("annotate", "--plan");
    const p = plan();
    const e = p.entries.find((x: any) => x.pattern === "server-5xx-response");
    e.decision = "accept";
    fx.write(PLAN, JSON.stringify(p));
    await fx.cli("annotate", "--apply", "--write");
    const once = fx.read("src/h.ts");
    expect((once.match(/callsign:failure/g) ?? []).length).toBe(1);
    // stale plan (file hash differs) and a fresh plan both leave it alone
    await fx.cli("annotate", "--apply", "--write");
    const re = await fx.cli("annotate", "--plan", "--json");
    expect(re.json.alreadyMarked).toBeGreaterThan(0);
    decide((x) => (x.decision = "accept"));
    await fx.cli("annotate", "--apply", "--write");
    expect(fx.read("src/h.ts")).toBe(once);
  });

  it("keeps @ts-expect-error and eslint directives attached to their line", async () => {
    const src = `export async function sync(client: any) {\n  try {\n    await client.send();\n  } catch (err) {\n    // @ts-expect-error err is unknown here\n    console.log(err.nope);\n    return [];\n  }\n}\n`;
    fx = fixture({ "src/d.ts": src });
    await fx.cli("annotate", "--plan");
    decide((e) => (e.decision = "accept"));
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes[0].status).toBe("annotated");
    const out = fx.read("src/d.ts");
    expect(out).toMatch(
      /\/\/ callsign:failure [^\n]*\n\s*\/\/ @ts-expect-error err is unknown here\n\s*console\.log\(err\.nope\);/,
    );
  });

  it("does not queue sites that --apply could never annotate", async () => {
    fx = fixture({
      "src/a.ts": `import Stripe from "stripe";
const stripe = new Stripe("k");

export async function oneLine() {
  try { await stripe.invoices.list(); } catch (err) { console.log(err); }
}
`,
    });
    const r = await fx.cli("annotate", "--plan", "--json");
    expect(r.json).toMatchObject({ entries: 0, skippedUnsupported: 1 });
  });

  it("places the mark above a multi-line directive comment", async () => {
    fx = fixture({
      "src/a.ts": `import Stripe from "stripe";
const stripe = new Stripe("k");

export async function syncInvoices() {
  try {
    await stripe.invoices.list();
  } catch (err) {
    /* eslint-disable-next-line no-console
     * reason: operators read this */
    console.log("sync failed", err);
    return [];
  }
}
`,
    });
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      e.label = "Invoice sync failed";
    });
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes[0].status).toBe("annotated");
    expect(fx.read("src/a.ts")).toContain(
      "  } catch (err) {\n    // callsign:failure Invoice sync failed\n    /* eslint-disable-next-line no-console\n     * reason: operators read this */\n    console.log",
    );
  });

  it("annotates two .catch() sites in one statement separately", async () => {
    fx = fixture({
      "src/a.ts": `import Stripe from "stripe";
const stripe = new Stripe("k");

export async function loadAll() {
  const both = await Promise.all([
    stripe.invoices.list().catch((e) => { console.log(e); return []; }),
    stripe.customers.list().catch((e) => { console.log(e); return []; }),
  ]);
  return both;
}
`,
    });
    await fx.cli("annotate", "--plan");
    const entries = plan().entries;
    expect(entries).toHaveLength(2);
    decide((e) => {
      e.decision = "accept";
      e.label = e.guarded;
    });
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes.map((o: any) => o.status)).toEqual(["annotated", "annotated"]);
    const out = fx.read("src/a.ts");
    expect(out).toContain(".catch(/* callsign:failure stripe.invoices.list */ (e)");
    expect(out).toContain(".catch(/* callsign:failure stripe.customers.list */ (e)");
    const again = await fx.cli("annotate", "--plan", "--json");
    expect(again.json.alreadyMarked).toBe(2);
  });

  it("writes [user-facing] and [internal] intent brackets, keeps legacy plans valid, and rejects invalid intent", async () => {
    fx = fixture({ "src/a.ts": SRC });
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      e.intent = "user-facing";
      e.label = "Invoice sync failed";
    });
    // Preserves intent across re-plan while site code is unchanged.
    await fx.cli("annotate", "--plan");
    expect(plan().entries[0].intent).toBe("user-facing");

    const applied = await fx.cli("annotate", "--apply");
    expect(applied.code).toBe(0);
    expect(applied.out).toContain("callsign generate");
    expect(applied.out).toContain("callsign exposure");
    expect(fx.read("src/a.ts")).toContain("// callsign:failure[user-facing] Invoice sync failed\n");

    // Reset file and test [internal] + deprecated --write alias.
    fx.write("src/a.ts", SRC);
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      e.intent = "internal";
      e.label = "Background invoice sync failed";
    });
    const withWrite = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(withWrite.code).toBe(0);
    expect(withWrite.json.ok).toBe(true);
    expect(fx.read("src/a.ts")).toContain("// callsign:failure[internal] Background invoice sync failed\n");

    // Legacy schemaVersion 1 plan without intent field still works as unspecified.
    fx.write("src/a.ts", SRC);
    await fx.cli("annotate", "--plan");
    decide((e) => {
      e.decision = "accept";
      delete e.intent;
      e.label = "Legacy plan entry";
    });
    const legacy = await fx.cli("annotate", "--apply", "--json");
    expect(legacy.code).toBe(0);
    expect(fx.read("src/a.ts")).toContain("// callsign:failure Legacy plan entry\n");

    // Invalid intent fails plan validation with exit 2.
    decide((e) => {
      e.intent = "public";
    });
    const bad = await fx.cli("annotate", "--apply", "--json");
    expect(bad.code).toBe(2);
    expect(bad.json.ok).toBe(false);

    // --dry-run cannot be combined with --write or --plan.
    expect((await fx.cli("annotate", "--apply", "--dry-run", "--write", "--json")).code).toBe(2);
    expect((await fx.cli("annotate", "--plan", "--dry-run", "--json")).code).toBe(2);
  });

  it("prints non-zero alreadyMarked, skippedExperimental, and skippedUnsupported counts in --plan text output", async () => {
    fx = fixture({
      "src/a.ts": `import Stripe from "stripe";
const stripe = new Stripe("k");

export async function already() {
  try {
    await stripe.invoices.list();
  } catch (err) {
    // callsign:failure Already marked
    console.log(err);
  }
}

export async function oneLine() {
  try { await stripe.invoices.list(); } catch (err) { console.log(err); }
}

export async function httpFail() {
  const res = await fetch("/x");
  if (!res.ok) return null;
  return res.json();
}
`,
    });
    const text = await fx.cli("annotate", "--plan");
    expect(text.code).toBe(0);
    expect(text.out).toContain("1 already marked");
    expect(text.out).toContain("1 experimental skipped");
    expect(text.out).toContain("1 unsupported skipped");
  });

  it("annotates an unmarked .catch() sibling when another .catch() in Promise.all is already marked", async () => {
    fx = fixture({
      "src/a.ts": `import Stripe from "stripe";
const stripe = new Stripe("k");

export async function loadAll() {
  const both = await Promise.all([
    stripe.invoices.list().catch(/* callsign:failure invoice list failed */ (e) => { console.log(e); return []; }),
    stripe.customers.list().catch((e) => { console.log(e); return []; }),
  ]);
  return both;
}
`,
    });
    const planned = await fx.cli("annotate", "--plan", "--json");
    expect(planned.code).toBe(0);
    expect(planned.json).toMatchObject({ entries: 1, alreadyMarked: 1 });
    const entries = plan().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0].guarded).toBe("stripe.customers.list");
    decide((e) => {
      e.decision = "accept";
      e.label = "customer list failed";
    });
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes.map((o: any) => o.status)).toEqual(["annotated"]);
    const out = fx.read("src/a.ts");
    expect(out).toContain(".catch(/* callsign:failure invoice list failed */ (e)");
    expect(out).toContain(".catch(/* callsign:failure customer list failed */ (e)");
    const again = await fx.cli("annotate", "--plan", "--json");
    expect(again.json).toMatchObject({ entries: 0, alreadyMarked: 2 });
  });

  it("annotates statement-start chained .catch() calls inline", async () => {
    const { locate } = await import("../src/annotate.js");
    const expr = 'fetch("/a").catch(() => {}).then(() => fetch("/b").catch(() => {}));\n';
    const first = locate("src/a.ts", expr, 1, 1);
    expect(first).toMatchObject({ kind: "insert", inline: true, offset: expr.indexOf("() => {}") });

    const src = `export function loadChained() {
  fetch("/a").catch((e) => { console.log(e); }).then(() => fetch("/b").catch((e) => { console.log(e); }));
}
`;
    fx = fixture({ "src/a.ts": src });
    const planned = await fx.cli("annotate", "--plan", "--json");
    expect(planned.code).toBe(0);
    expect(planned.json).toMatchObject({ entries: 2, alreadyMarked: 0 });
    const labels = ["first fetch failed", "second fetch failed"];
    decide((e) => {
      e.decision = "accept";
      e.label = labels.shift()!;
    });
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes.map((o: any) => o.status)).toEqual(["annotated", "annotated"]);
    const out = fx.read("src/a.ts");
    expect(out).toContain('fetch("/a").catch(/* callsign:failure first fetch failed */ (e) => { console.log(e); })');
    expect(out).toContain('fetch("/b").catch(/* callsign:failure second fetch failed */ (e) => { console.log(e); })');
    const again = await fx.cli("annotate", "--plan", "--json");
    expect(again.json).toMatchObject({ entries: 0, alreadyMarked: 2 });
  });

  it("treats a mark above a statement-start .catch() as marking only that call", async () => {
    const src = `export function loadChained() {
  // callsign:failure first fetch failed
  fetch("/a").catch((e) => { console.log(e); }).then(() => fetch("/b").catch((e) => { console.log(e); }));
}
`;
    fx = fixture({ "src/a.ts": src });
    const planned = await fx.cli("annotate", "--plan", "--json");
    expect(planned.code).toBe(0);
    expect(planned.json).toMatchObject({ entries: 1, alreadyMarked: 1 });
    decide((e) => {
      e.decision = "accept";
      e.label = "second fetch failed";
    });
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes.map((o: any) => o.status)).toEqual(["annotated"]);
    const out = fx.read("src/a.ts");
    expect(out).toContain('// callsign:failure first fetch failed\n  fetch("/a").catch((e) => { console.log(e); })');
    expect(out).toContain('fetch("/b").catch(/* callsign:failure second fetch failed */ (e) => { console.log(e); })');
    const again = await fx.cli("annotate", "--plan", "--json");
    expect(again.json).toMatchObject({ entries: 0, alreadyMarked: 2 });
  });
});

describe("annotate parses each file once", () => {
  it("locating many sites of one file, then verifying the edit, reuses the parsed tree", async () => {
    const babel = await import("@babel/parser");
    const calls = { n: 0 };
    vi.resetModules();
    vi.doMock("@babel/parser", () => ({
      ...babel,
      parse: (...a: Parameters<typeof babel.parse>) => {
        calls.n++;
        return babel.parse(...a);
      },
    }));
    try {
      const { locate } = await import("../src/annotate.js");
      const src = SRC;
      const lines = src.split("\n");
      const line = lines.findIndex((l) => l.includes("catch")) + 1;
      for (let i = 0; i < 5; i++) locate("src/a.ts", src, line, lines[line - 1]!.indexOf("catch") + 1);
      expect(calls.n).toBe(1);
    } finally {
      vi.doUnmock("@babel/parser");
      vi.resetModules();
    }
  });

  it("reuses cached metadata, calls collectMarks once per file, and prunes AST walks", async () => {
    const { createHash } = await import("node:crypto");
    const babel = await import("@babel/parser");
    const astMod = await import("../src/ast.js");
    const marksMod = await import("../src/failure-marks.js");

    const parts = ['import Stripe from "stripe";', 'const stripe = new Stripe("k");', ""];
    for (let i = 0; i < 20; i++) {
      const directive =
        i % 2 === 0
          ? `    // @ts-expect-error dynamic error ${i}`
          : `    /* eslint-disable-next-line no-console\n     * operator log ${i} */`;
      parts.push(
        `// Comment before handler ${i}`,
        `export async function syncBatch${i}() {`,
        `  try {`,
        `    await stripe.invoices.list();`,
        `  } catch (err) {`,
        directive,
        `    console.log("sync failed", ${i}, err);`,
        `    return [];`,
        `  }`,
        `}`,
        "",
      );
    }
    const multiSrc = parts.join("\n");
    const lines = multiSrc.split("\n");
    const catchPositions = lines
      .map((text, idx) => ({ line: idx + 1, col: text.indexOf("catch") + 1 }))
      .filter((p) => p.col > 0);
    expect(catchPositions).toHaveLength(20);

    // Count total AST nodes in the file for a full-tree baseline.
    const fullAst = babel.parse(multiSrc, { sourceType: "unambiguous", plugins: ["typescript"] }) as unknown as {
      program: astMod.Node;
    };
    let totalNodes = 0;
    astMod.walk(fullAst.program, [], () => {
      totalNodes++;
    });

    let collectMarksCalls = 0;
    let forEachChildCalls = 0;
    vi.resetModules();
    vi.doMock("../src/failure-marks.js", () => ({
      ...marksMod,
      collectMarks: (...a: Parameters<typeof marksMod.collectMarks>) => {
        collectMarksCalls++;
        return marksMod.collectMarks(...a);
      },
    }));
    vi.doMock("../src/ast.js", () => ({
      ...astMod,
      forEachChild: (...a: Parameters<typeof astMod.forEachChild>) => {
        forEachChildCalls++;
        return astMod.forEachChild(...a);
      },
    }));

    try {
      const { locate, planAnnotations, applyPlan } = await import("../src/annotate.js");
      const { loadConfig } = await import("../src/config.js");

      // Locating all 20 sites should compute marks once and visit only offset-containing branches.
      for (const pos of catchPositions) {
        const res = locate("src/multi.ts", multiSrc, pos.line, pos.col);
        expect(res.kind).toBe("insert");
      }
      expect(collectMarksCalls).toBe(1);
      expect(forEachChildCalls).toBeLessThan(catchPositions.length * totalNodes * 0.25);

      // End-to-end planAnnotations + applyPlan parity on multi-site file with directives & comments.
      fx = fixture({ "src/multi.ts": multiSrc });
      const loaded = loadConfig(fx.root);
      const planned = await planAnnotations(loaded, null);
      expect(planned.plan.entries).toHaveLength(20);
      const expectedFileHash = createHash("sha256").update(multiSrc).digest("hex");
      for (const [idx, entry] of planned.plan.entries.entries()) {
        expect(entry.fileHash).toBe(expectedFileHash);
        expect(entry.siteHash).toMatch(/^[0-9a-f]{64}$/);
        expect(entry.snippet).toContain(`syncBatch${idx}`);
        expect(entry.snippet).toContain(`console.log("sync failed", ${idx}, err);`);
      }

      const acceptedPlan = {
        ...planned.plan,
        entries: planned.plan.entries.map((e, idx) => ({
          ...e,
          decision: "accept" as const,
          label: `Batch ${idx} failed`,
        })),
      };
      const marksBeforeApply = collectMarksCalls;
      const applied = applyPlan(loaded, acceptedPlan, true);
      expect(applied.written).toBe(true);
      expect(applied.outcomes).toHaveLength(20);
      expect(applied.outcomes.every((o) => o.status === "annotated")).toBe(true);
      // Only the newly edited `next` source should invoke collectMarks; unmodified `source` reuses cached marks.
      expect(collectMarksCalls).toBe(marksBeforeApply + 1);

      const out = fx.read("src/multi.ts");
      expect(out).toContain(
        "  } catch (err) {\n    // callsign:failure Batch 0 failed\n    // @ts-expect-error dynamic error 0\n    console.log",
      );
      expect(out).toContain(
        "  } catch (err) {\n    // callsign:failure Batch 1 failed\n    /* eslint-disable-next-line no-console\n     * operator log 1 */\n    console.log",
      );
    } finally {
      vi.doUnmock("../src/failure-marks.js");
      vi.doUnmock("../src/ast.js");
      vi.resetModules();
    }
  });

  it("verifies files with hundreds of comments cleanly and still rejects edits that move directives", async () => {
    const commentLines: string[] = ['import Stripe from "stripe";', 'const stripe = new Stripe("k");', ""];
    for (let i = 0; i < 400; i++) {
      commentLines.push(i % 2 === 0 ? `// commentary line ${i} explaining domain rule` : `/* block commentary ${i} */`);
    }
    for (let i = 0; i < 10; i++) {
      commentLines.push(
        `export async function heavy${i}() {`,
        `  try {`,
        `    await stripe.invoices.list();`,
        `  } catch (err) {`,
        `    /* inline note ${i} */`,
        `    console.log("heavy failed", ${i}, err);`,
        `    return [];`,
        `  }`,
        `}`,
        "",
      );
    }
    const heavySrc = commentLines.join("\n");
    fx = fixture({ "src/heavy.ts": heavySrc });
    await fx.cli("annotate", "--plan");
    expect(plan().entries).toHaveLength(10);
    decide((e) => {
      e.decision = "accept";
      e.label = `Heavy ${e.symbol} failed`;
    });
    const w = await fx.cli("annotate", "--apply", "--write", "--json");
    expect(w.json.outcomes).toHaveLength(10);
    expect(w.json.outcomes.every((o: any) => o.status === "annotated")).toBe(true);
    const annotated = fx.read("src/heavy.ts");
    expect((annotated.match(/\/\/ callsign:failure Heavy heavy\d+ failed/g) ?? []).length).toBe(10);
    expect(annotated).toContain("// commentary line 398 explaining domain rule");
    expect(annotated).toContain("/* block commentary 399 */");

    // A directive sharing a line with preceding code cannot be climbed over by aboveDirectives,
    // so inserting a mark below it moves the directive's target line and verification must reject it.
    const movedDirectiveSrc = `export function handler(req: any, res: any) {
  try {
    run();
  } catch (e) {
    void 0; /* eslint-disable-next-line no-console
     * attached to next line */
    res.status(500).json({ error: "x" });
  }
}
function run() {}
`;
    fx.write("src/tricky.ts", movedDirectiveSrc);
    await fx.cli("annotate", "--plan");
    const p = plan();
    const trickyEntry = p.entries.find((e: any) => e.file === "src/tricky.ts" && e.pattern === "server-5xx-response");
    expect(trickyEntry).toBeTruthy();
    trickyEntry.decision = "accept";
    fx.write(PLAN, JSON.stringify(p));
    const rejected = await fx.cli("annotate", "--apply", "--write", "--json");
    const outcome = rejected.json.outcomes.find((o: any) => o.file === "src/tricky.ts");
    expect(outcome).toMatchObject({ status: "skipped" });
    expect(outcome.reason).toMatch(/did not verify/);
    expect(fx.read("src/tricky.ts")).toBe(movedDirectiveSrc);
  });
});
