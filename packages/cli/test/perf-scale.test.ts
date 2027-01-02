import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it } from "vitest";
import { insideRootChecker, isInsideRoot, isSymlink } from "../src/boundary.js";
import { changedFiles, changedFilesFor } from "../src/changed.js";
import { languageById } from "../src/languages/catalog.js";
import { lex } from "../src/languages/lexer.js";
import { codeOnly } from "../src/wiring.js";

const dirs: string[] = [];
function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

describe("insideRootChecker", () => {
  it("answers exactly like isInsideRoot, including for symlinked directories that leave the project", () => {
    const root = tmp("callsign-perf-root-");
    const outside = tmp("callsign-perf-out-");
    mkdirSync(join(root, "src/deep"), { recursive: true });
    writeFileSync(join(root, "src/a.ts"), "");
    writeFileSync(join(root, "src/deep/b.ts"), "");
    writeFileSync(join(outside, "c.ts"), "");
    let linked = true;
    let insideLinked = true;
    try {
      symlinkSync(outside, join(root, "src/escape"), "junction");
    } catch {
      linked = false;
    }
    try {
      symlinkSync(join(root, "src/deep"), join(root, "src/inside"), "junction");
    } catch {
      insideLinked = false;
    }
    const check = insideRootChecker(root);
    const rejectSymlinks = insideRootChecker(root, { rejectSymlinks: true });
    const targets = [
      join(root, "src/a.ts"),
      join(root, "src/deep/b.ts"),
      join(root, "src/missing/new.ts"),
      join(outside, "c.ts"),
      join(root, "..", "elsewhere.ts"),
      ...(linked ? [join(root, "src/escape/c.ts"), join(root, "src/escape")] : []),
      ...(insideLinked ? [join(root, "src/inside"), join(root, "src/inside/b.ts")] : []),
    ];
    for (const t of targets) expect(check(t), t).toBe(isInsideRoot(root, t));
    for (const t of targets) expect(rejectSymlinks(t), t).toBe(!isSymlink(t) && isInsideRoot(root, t));
    expect(check(join(root, "src/a.ts"))).toBe(true);
    expect(check(join(outside, "c.ts"))).toBe(false);
    if (linked) expect(check(join(root, "src/escape/c.ts"))).toBe(false);
    if (insideLinked) {
      // A link whose target is inside the root passes the normal check but is rejected as a link.
      expect(check(join(root, "src/inside"))).toBe(true);
      expect(rejectSymlinks(join(root, "src/inside"))).toBe(false);
      expect(rejectSymlinks(join(root, "src/inside/b.ts"))).toBe(true);
    }
  });
});

describe("changedFilesFor", () => {
  function monorepo(): string {
    const root = tmp("callsign-perf-git-");
    for (const p of ["a", "b", "c"]) {
      mkdirSync(join(root, "packages", p, "src"), { recursive: true });
      writeFileSync(join(root, "packages", p, "src/x.ts"), "export const x = 1;\n");
    }
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    writeFileSync(join(root, "packages/a/src/x.ts"), "export const x = 2;\n");
    writeFileSync(join(root, "packages/b/src/new.ts"), "export const y = 1;\n");
    writeFileSync(join(root, "top.ts"), "");
    return root;
  }

  it("gives each package the same answer as asking git for it alone", () => {
    const root = monorepo();
    const roots = ["a", "b", "c"].map((p) => join(root, "packages", p));
    const batched = changedFilesFor(roots);
    for (const r of roots) expect(batched.get(r)).toEqual(changedFiles(r));
    expect(batched.get(roots[0]!)).toEqual({ ok: true, base: "HEAD", files: ["src/x.ts"] });
    expect(batched.get(roots[1]!)).toEqual({ ok: true, base: "HEAD", files: ["src/new.ts"] });
    expect(batched.get(roots[2]!)).toEqual({ ok: true, base: "HEAD", files: [] });
    // The workspace root sees every package's files, with their directory.
    expect(changedFilesFor([root]).get(root)).toEqual({ ok: true, base: "HEAD", files: ["packages/a/src/x.ts", "packages/b/src/new.ts", "top.ts"] });
  });

  it("reports a missing revision and a non-repository per package", () => {
    const root = monorepo();
    const pkg = join(root, "packages/a");
    expect(changedFilesFor([pkg], "nope").get(pkg)).toEqual({ ok: false, base: "nope", reason: "git revision nope was not found" });
    expect(changedFilesFor([pkg], "--bad").get(pkg)).toMatchObject({ ok: false });
    const plain = tmp("callsign-perf-plain-");
    expect(changedFilesFor([plain]).get(plain)).toMatchObject({ ok: false, reason: "not a git repository (or git is not installed)" });
  });

  it("uses the merge base when a base is given", () => {
    const root = monorepo();
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "work");
    const pkg = join(root, "packages/a");
    expect(changedFilesFor([pkg]).get(pkg)).toEqual({ ok: true, base: "HEAD", files: [] });
    expect(changedFilesFor([pkg], "HEAD~1").get(pkg)).toEqual({ ok: true, base: "HEAD~1", files: ["src/x.ts"] });
  });
});

describe("lexer throughput", () => {
  const corpora: [string, string][] = [
    [
      "python",
      `class OrderService:\n    """Service docstring."""\n    def process(self, order_id, amount, customer):\n        # Validate inputs\n        if not order_id:\n            raise ValueError("order_id is required")\n        if amount <= 0:\n            raise ValueError(f"invalid amount: {amount}")\n        raw_path = r"C:\\data\\orders\\log.txt"\n        total = amount * 1.08 + len(customer)\n        return {"status": "ok", "id": order_id, "path": raw_path, "total": total}\n`.repeat(300),
    ],
    [
      "java",
      `public class OrderService {\n    /* Process an order. */\n    public String process(int orderId, double amount, String customer) {\n        // Check id\n        if (orderId <= 0) throw new IllegalArgumentException("bad id");\n        char tag = 'A';\n        return customer + ":" + tag + ":" + (amount * 1.08);\n    }\n}\n`.repeat(300),
    ],
    [
      "go",
      `func processOrder(orderID int, amount float64, customer string) (string, error) {\n\t// Validate\n\tif orderID <= 0 {\n\t\treturn "", errors.New("bad id")\n\t}\n\traw := \`raw // not comment\`\n\treturn fmt.Sprintf("%s:%s:%.2f", customer, raw, amount*1.08), nil\n}\n`.repeat(300),
    ],
    [
      "rust",
      `pub fn process_order<'a>(order_id: i64, amount: f64, customer: &'a str) -> Result<String, &'a str> {\n    /* outer /* nested */ comment */\n    if order_id <= 0 { return Err("invalid"); }\n    let raw = r#"raw "quoted" // comment"#;\n    let tag = 'x';\n    Ok(format!("{}:{}:{}:{}", customer, tag, raw, amount * 1.08))\n}\n`.repeat(300),
    ],
  ];

  function scan(src: string): number {
    let sum = 0;
    for (let i = 0; i < src.length; i++) sum = (sum + src.charCodeAt(i)) | 0;
    return sum;
  }

  it("maintains high throughput across Python, Java, Go, and Rust without per-character allocations", () => {
    let sink = 0;
    for (const [id, src] of corpora) {
      const lang = languageById(id)!;
      // Warm up JIT and language dispatch cache before measuring.
      for (let w = 0; w < 3; w++) {
        const res = lex(src, lang);
        expect(res.mask).toHaveLength(src.length);
        sink += scan(src);
      }
      const bytes = Buffer.byteLength(src, "utf8");
      const mbps = (seconds: number) => bytes / (1024 * 1024) / seconds;
      // Compare against a plain character scan on the same machine. Time single calls, alternating
      // the lexer with the scan and keeping the fastest sample of each, so a busy CI runner shows
      // up as a few slow samples instead of dragging a whole measurement down. A regression to
      // per-character work still leaves the ratio an order of magnitude lower on every attempt.
      let bestRatio = 0;
      let detail = "";
      for (let attempt = 0; attempt < 3 && bestRatio <= 0.03; attempt++) {
        let lexMbps = 0;
        let scanMbps = 0;
        for (let i = 0; i < 30; i++) {
          let t0 = performance.now();
          lex(src, lang);
          lexMbps = Math.max(lexMbps, mbps((performance.now() - t0) / 1000));
          t0 = performance.now();
          sink += scan(src);
          scanMbps = Math.max(scanMbps, mbps((performance.now() - t0) / 1000));
        }
        if (lexMbps / scanMbps > bestRatio) {
          bestRatio = lexMbps / scanMbps;
          detail = `${lexMbps.toFixed(1)} MB/s vs ${scanMbps.toFixed(1)} MB/s scan, ratio ${bestRatio.toFixed(3)}`;
        }
      }
      expect(bestRatio, `${id} lexer throughput (${detail})`).toBeGreaterThan(0.03);
    }
    expect(sink).toBeGreaterThan(0);
  });
});

describe("codeOnly", () => {
  it("scans a 4,000-line string-heavy file in linear time", () => {
    const lines = [`import { sentryIntegration } from "@callsign/runtime/observability";`];
    for (let i = 0; i < 4000; i++) {
      lines.push(`export const msg_${i} = "error message ${i} with \\"quotes\\" and text";`);
    }
    const source = lines.join("\n");
    const t0 = performance.now();
    const stripped = codeOnly(source);
    const elapsedMs = performance.now() - t0;
    expect(stripped).toContain(`from "@callsign/runtime/observability"`);
    expect(stripped).not.toContain("error message 3999");
    expect(elapsedMs).toBeLessThan(250);
  });
});
