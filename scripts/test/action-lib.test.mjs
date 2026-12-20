import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import {
  combineRawOutput,
  ensureBase,
  escapeWorkflowMessage,
  escapeWorkflowProperty,
  failureGuidance,
  findExisting,
  formatCheckOutput,
  formatCheckSummary,
  formatIssueAnnotations,
  markerFor,
  parseCheckJson,
  resolveAnnotationPath,
  upsertComment,
} from "../../action/lib.mjs";

const repo = resolve(import.meta.dirname, "../..");
const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "callsign-action-lib-"));
  dirs.push(d);
  return d;
};
const git = (cwd, ...args) => {
  const r = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  );
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

describe("action.yml and run.mjs agree on the comment input", () => {
  it("hands the token to the script whatever spelling of `comment` is used", () => {
    const yml = readFileSync(join(repo, "action.yml"), "utf8").replace(/\r\n/g, "\n");
    assert.match(yml, /^runs:\n {2}using: node24\n {2}main: action\/run\.mjs$/m);
    const tokenBlock = /^ {2}github-token:\n((?: {4}.*\n?)*)/m.exec(yml)?.[1] ?? "";
    assert.match(tokenBlock, /default:\s*\$\{\{\s*github\.token\s*\}\}/);
    assert.doesNotMatch(tokenBlock, /inputs\.comment/, "the token must not depend on how `comment` is spelled");
  });
});

describe("comment markers", () => {
  it("keeps the original marker for the repository root and separates other folders", () => {
    assert.equal(markerFor(""), "<!-- callsign-action -->");
    assert.equal(markerFor("."), "<!-- callsign-action -->");
    assert.notEqual(markerFor("apps/web"), markerFor("apps/api"));
    assert.equal(markerFor("apps\\web"), markerFor("apps/web"));
    assert.ok(!markerFor("a-->b").slice(0, -4).includes("-->"), "a folder name cannot close the comment");
    assert.ok(!markerFor("apps/web").startsWith("<!-- callsign-action -->"));
  });

  it("prefers a bot's comment, but also finds one written by a user token", () => {
    const m = markerFor("apps/web");
    assert.equal(findExisting([{ id: 1, body: `${m}\nx`, user: { type: "User" } }], m)?.id, 1);
    assert.equal(
      findExisting(
        [
          { id: 1, body: `${m}\nx`, user: { type: "User" } },
          { id: 2, body: `${m}\ny`, user: { type: "Bot" } },
        ],
        m,
      )?.id,
      2,
    );
    assert.equal(findExisting([{ id: 3, body: `${markerFor("apps/api")}\nz`, user: { type: "Bot" } }], m), undefined);
  });
});

describe("upsertComment", () => {
  /** A tiny GitHub comments API with `count` comments on the pull request. */
  async function server(comments, { patchStatus = 200 } = {}) {
    const calls = [];
    const s = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const url = new URL(req.url, "http://x");
        calls.push({ method: req.method, path: url.pathname, page: url.searchParams.get("page"), body });
        res.setHeader("content-type", "application/json");
        if (req.method === "GET") {
          const page = Number(url.searchParams.get("page") ?? 1);
          return res.end(JSON.stringify(comments.slice((page - 1) * 100, page * 100)));
        }
        res.statusCode = req.method === "PATCH" ? patchStatus : 201;
        res.end("{}");
      });
    });
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    return { calls, api: `http://127.0.0.1:${s.address().port}/repos/o/r/issues`, close: () => s.close() };
  }

  it("finds its comment beyond the first 100 and updates it instead of posting a duplicate", async () => {
    const marker = markerFor("apps/web");
    const comments = Array.from({ length: 130 }, (_, i) => ({
      id: i + 1,
      body: i === 120 ? `${marker}\nold` : "chatter",
      user: { type: "User" },
    }));
    const s = await server(comments);
    const r = await upsertComment({ api: s.api, number: 7, token: "t", marker, body: `${marker}\nnew` });
    s.close();
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(
      s.calls.filter((c) => c.method === "GET").map((c) => c.page),
      ["1", "2"],
    );
    const writes = s.calls.filter((c) => c.method !== "GET");
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, "PATCH");
    assert.equal(writes[0].path, "/repos/o/r/issues/comments/121");
  });

  it("posts a new comment when none carries the marker (another folder's comment is left alone)", async () => {
    const s = await server([{ id: 1, body: `${markerFor("apps/api")}\nother`, user: { type: "Bot" } }]);
    const r = await upsertComment({ api: s.api, number: 7, token: "t", marker: markerFor("apps/web"), body: "x" });
    s.close();
    assert.equal(r.ok, true);
    assert.deepEqual(
      s.calls.filter((c) => c.method !== "GET").map((c) => c.method),
      ["POST"],
    );
  });

  it("posts its own comment when the matching one cannot be edited", async () => {
    const marker = markerFor(".");
    const s = await server([{ id: 5, body: `${marker}\nsomeone else`, user: { type: "User" } }], { patchStatus: 403 });
    const r = await upsertComment({ api: s.api, number: 7, token: "t", marker, body: `${marker}\nmine` });
    s.close();
    assert.equal(r.ok, true);
    assert.deepEqual(
      s.calls.filter((c) => c.method !== "GET").map((c) => c.method),
      ["PATCH", "POST"],
    );
  });

  it("gives up with a message, instead of hanging, when the API does not answer", async () => {
    const s = createServer(() => {});
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const r = await upsertComment({
      api: `http://127.0.0.1:${s.address().port}/i`,
      number: 1,
      token: "t",
      marker: markerFor("."),
      body: "x",
      timeoutMs: 200,
    });
    s.closeAllConnections();
    s.close();
    assert.equal(r.ok, false);
    assert.match(r.message, /timed out/);
  });
});

describe("ensureBase", () => {
  /** A remote with a long main, and a PR branch forked from main's early commit. */
  function remote() {
    const dir = tmp();
    const src = join(dir, "src");
    mkdirSync(src);
    git(src, "init", "-q", "-b", "main");
    for (let i = 0; i < 6; i++) {
      writeFileSync(join(src, "f.txt"), `${i}\n`);
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", `c${i}`);
      if (i === 2) git(src, "branch", "pr");
    }
    git(src, "checkout", "-q", "pr");
    for (let i = 0; i < 3; i++) {
      writeFileSync(join(src, "g.txt"), `${i}\n`);
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", `p${i}`);
    }
    return { dir, url: `file://${src.replace(/\\/g, "/")}` };
  }

  it("deepens a depth-1 pull request checkout until HEAD and the base share a history", () => {
    const { dir, url } = remote();
    const work = join(dir, "work");
    git(dir, "clone", "-q", "--depth=1", "--branch", "pr", "--no-tags", url, work);
    assert.equal(git(work, "rev-parse", "--is-shallow-repository"), "true");
    assert.equal(ensureBase(work, "main"), true);
    assert.ok(git(work, "merge-base", "origin/main", "HEAD"));
  });

  it("reports false when the base branch does not exist", () => {
    const { dir, url } = remote();
    const work = join(dir, "work");
    git(dir, "clone", "-q", "--depth=1", "--branch", "pr", "--no-tags", url, work);
    assert.equal(ensureBase(work, "nope"), false);
  });

  it("fetches the base branch on a non-shallow single-branch checkout with an unpushed local commit on HEAD", () => {
    const { dir, url } = remote();
    const work = join(dir, "work");
    git(dir, "clone", "-q", "--single-branch", "--branch", "pr", "--no-tags", url, work);
    assert.equal(git(work, "rev-parse", "--is-shallow-repository"), "false");
    writeFileSync(join(work, "local-ci.txt"), "local commit\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "local CI commit");
    assert.equal(ensureBase(work, "main"), true);
    assert.ok(git(work, "merge-base", "origin/main", "HEAD"));
  });

  it("recovers the merge base on a shallow checkout with an unpushed local commit on HEAD", () => {
    const { dir, url } = remote();
    const work = join(dir, "work");
    git(dir, "clone", "-q", "--depth=1", "--branch", "pr", "--no-tags", url, work);
    assert.equal(git(work, "rev-parse", "--is-shallow-repository"), "true");
    writeFileSync(join(work, "local-ci.txt"), "local commit\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "local CI commit");
    assert.equal(ensureBase(work, "main"), true);
    assert.ok(git(work, "merge-base", "origin/main", "HEAD"));
  });
});

describe("parseCheckJson and combineRawOutput", () => {
  it("parses valid schemaVersion 1 check results and error envelopes", () => {
    const okJson = JSON.stringify({ schemaVersion: 1, command: "check", ok: true, autoFixable: false, issues: [] });
    assert.equal(parseCheckJson(okJson)?.ok, true);

    const errJson = JSON.stringify({
      schemaVersion: 1,
      command: "check",
      ok: false,
      error: { type: "config-invalid", message: "Invalid config", details: ["bad field"] },
    });
    assert.equal(parseCheckJson(errJson)?.error?.type, "config-invalid");
  });

  it("returns null for non-JSON or incompatible payloads and combines raw stdout/stderr", () => {
    assert.equal(parseCheckJson("Callsign check failed.\n"), null);
    assert.equal(parseCheckJson("{}"), null);
    assert.equal(parseCheckJson(JSON.stringify({ schemaVersion: 2, ok: false, issues: [] })), null);
    assert.equal(combineRawOutput("out line\n", "err line\n"), "out line\nerr line");
    assert.equal(combineRawOutput("", "only stderr\n"), "only stderr");
  });
});

describe("failureGuidance", () => {
  it("advises `callsign generate` for single-project auto-fixable issues", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: true,
      issues: [
        {
          type: "missing-identifier",
          file: "src/a.ts",
          line: 10,
          message: "Missing code",
          fix: { action: "generate", autoFixable: true },
        },
      ],
    });
    assert.match(msg, /Run `callsign generate`/);
    assert.doesNotMatch(msg, /by hand/);
  });

  it("advises `callsign generate` for monorepo auto-fixable issues", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: true,
      workspaces: [{ dir: "packages/api", name: "api", namespace: "API", ok: false, issues: [] }],
      issues: [
        {
          type: "missing-identifier",
          workspace: "packages/api",
          file: "packages/api/src/a.ts",
          line: 4,
          message: "Missing code",
          fix: { action: "generate", autoFixable: true },
        },
      ],
    });
    assert.match(msg, /Run `callsign generate`/);
    assert.doesNotMatch(msg, /by hand/);
  });

  it("advises `callsign baseline --prune` for baseline-stale issues", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: true,
      issues: [
        {
          type: "baseline-stale",
          file: "src/a.ts",
          line: 8,
          message: "Stale baseline entry",
          fix: { action: "prune-baseline", autoFixable: true },
        },
      ],
    });
    assert.match(msg, /callsign baseline --prune/);
    assert.doesNotMatch(msg, /by hand/);
  });

  it("advises `callsign generate --fix-reused` for retired-code-reused issues", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: false,
      issues: [
        {
          type: "retired-code-reused",
          file: "src/a.ts",
          line: 12,
          message: "Retired code reused",
          fix: { action: "replace-reused-identifier", autoFixable: false },
        },
      ],
    });
    assert.match(msg, /callsign generate --fix-reused/);
    assert.doesNotMatch(msg, /by hand/);
  });

  it("advises `callsign generate --fix-duplicates` for duplicate-identifier issues", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: false,
      issues: [
        {
          type: "duplicate-identifier",
          file: "src/a.ts",
          line: 15,
          message: "Duplicate code",
          fix: { action: "remove-duplicate-identifier", autoFixable: false },
        },
      ],
    });
    assert.match(msg, /callsign generate --fix-duplicates/);
    assert.doesNotMatch(msg, /by hand/);
  });

  it("advises manual changes for manual-only issues", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: false,
      issues: [
        {
          type: "identifier-changed",
          file: "src/a.ts",
          line: 20,
          message: "Code changed",
          fix: { action: "revert-identifier-change", autoFixable: false },
        },
      ],
    });
    assert.match(msg, /by hand/);
    assert.doesNotMatch(msg, /Run `callsign generate`/);
  });

  it("reports exit-code-2 error details instead of manual-fix guidance", () => {
    const msg = failureGuidance({
      schemaVersion: 1,
      command: "check",
      ok: false,
      error: {
        type: "config-invalid",
        message: "callsign.config.json is invalid",
        details: ["namespace must be uppercase"],
        hint: "Fix callsign.config.json and re-run.",
      },
    });
    assert.match(msg, /config-invalid/);
    assert.match(msg, /callsign\.config\.json is invalid/);
    assert.match(msg, /Fix callsign\.config\.json/);
    assert.doesNotMatch(msg, /by hand/);
    assert.doesNotMatch(msg, /callsign generate/);
  });

  it("handles non-JSON fallback text safely for bare and runner-prefixed hints", () => {
    for (const cmd of [
      "callsign generate",
      "pnpm exec callsign generate",
      "npx --no -- callsign generate",
      "yarn callsign generate",
      "bun run callsign generate",
      "node .callsign/cli/callsign.js generate",
    ]) {
      assert.match(
        failureGuidance(`Callsign check failed.\n\nRun \`${cmd}\` to fix all of these.`),
        /Run `callsign generate` to fix what it can/,
        cmd,
      );
    }
    assert.match(
      failureGuidance("Callsign check failed.\n\nRun `callsign generate` here to fix all of these."),
      /callsign generate/,
    );
    assert.match(
      failureGuidance("Callsign check failed.\n\nRun `callsign baseline --prune` to fix all of these."),
      /callsign baseline --prune/,
    );
    assert.match(
      failureGuidance("Callsign check failed.\n\nRun `pnpm exec callsign baseline --prune` to fix all of these."),
      /callsign baseline --prune/,
    );
    assert.match(
      failureGuidance("Callsign check failed.\n\nRun `pnpm exec callsign check --fix` to fix all of these."),
      /callsign check --fix/,
    );
    assert.match(
      failureGuidance(
        "Callsign check failed.\n\nRun `pnpm exec callsign check --fix --base origin/main` to fix all of these.",
      ),
      /callsign check --fix/,
    );
    const manual = failureGuidance("Callsign check failed.\n  registry-code-removed\n  Fix: restore the code");
    assert.match(manual, /by hand/);
    assert.doesNotMatch(manual, /Run `callsign generate`/);
  });
});

describe("inline annotations and workflow command escaping", () => {
  it("escapes %, CR, LF, :, and , in properties and %, CR, LF in messages", () => {
    assert.equal(escapeWorkflowProperty("100%:a,b\r\nc"), "100%25%3Aa%2Cb%0D%0Ac");
    assert.equal(escapeWorkflowMessage("100%\r\n::set-env name=X::Y"), "100%25%0D%0A::set-env name=X::Y");
  });

  it("prefixes working-directory relative to the repo root and normalizes slashes", () => {
    assert.equal(resolveAnnotationPath("src/index.ts", ""), "src/index.ts");
    assert.equal(resolveAnnotationPath("src/index.ts", "."), "src/index.ts");
    assert.equal(resolveAnnotationPath("./src/index.ts", "examples/nextjs-app"), "examples/nextjs-app/src/index.ts");
    assert.equal(resolveAnnotationPath("src\\index.ts", "examples\\nextjs-app\\"), "examples/nextjs-app/src/index.ts");
  });

  it("formats inline annotations with escaping, working-directory prefixing, and a 10-annotation cap", () => {
    const issues = [
      {
        type: "missing-identifier",
        file: "src/a:b,c%1.ts",
        line: 42,
        message: "Missing code\n::warning::injected",
        fix: { instructions: "Run generate\r\nnow." },
      },
      {
        type: "registry-missing",
        file: ".callsign/errors.json",
        message: "Registry file is missing",
        fix: { instructions: "Run generate." },
      },
      {
        type: "integrity-base-unavailable",
        message: "No file location on this issue",
        fix: { instructions: "Fetch history." },
      },
      ...Array.from({ length: 12 }, (_, idx) => ({
        type: "missing-identifier",
        file: `src/file-${idx}.ts`,
        line: idx + 1,
        message: `Missing code #${idx}`,
        fix: { instructions: "Run generate." },
      })),
    ];

    const res = formatIssueAnnotations(issues, { workingDir: "apps/web" });
    assert.equal(res.totalLocated, 14);
    assert.equal(res.annotations.length, 10);
    assert.equal(res.omitted, 4);
    assert.equal(
      res.annotations[0],
      "::error file=apps/web/src/a%3Ab%2Cc%251.ts,line=42,title=Callsign (missing-identifier)::Missing code%0A::warning::injected Fix: Run generate%0D%0Anow.",
    );
    assert.equal(
      res.annotations[1],
      "::error file=apps/web/.callsign/errors.json,title=Callsign (registry-missing)::Registry file is missing Fix: Run generate.",
    );
  });
});

describe("formatCheckOutput and formatCheckSummary", () => {
  it("renders exit-code-2 error message and details in console output and Job Summary", () => {
    const parsed = {
      schemaVersion: 1,
      command: "check",
      ok: false,
      error: {
        type: "config-invalid",
        message: "Invalid callsign.config.json",
        details: ["namespace must match /^[A-Z]+$/", "include must be an array"],
        hint: "Fix callsign.config.json.",
      },
    };
    const consoleText = formatCheckOutput(parsed);
    assert.match(consoleText, /Invalid callsign\.config\.json/);
    assert.match(consoleText, /namespace must match/);

    const md = formatCheckSummary({ ok: false, scope: "the whole project", parsed, exitCode: 2 });
    assert.match(md, /### Callsign check: failed/);
    assert.match(md, /Invalid callsign\.config\.json/);
    assert.match(md, /namespace must match/);
    assert.match(md, /include must be an array/);
  });

  it("includes omitted counts and annotation cap notices for long summaries", () => {
    const parsed = {
      schemaVersion: 1,
      command: "check",
      ok: false,
      autoFixable: true,
      issues: Array.from({ length: 25 }, (_, i) => ({
        type: "missing-identifier",
        file: `src/f${i}.ts`,
        line: i + 1,
        message: `Missing code ${i}`,
        fix: { instructions: "Run generate." },
      })),
    };
    const md = formatCheckSummary({ ok: false, scope: "the whole project", parsed, exitCode: 1 });
    assert.match(md, /5 more issues omitted \(showing first 20 of 25\)/);
    assert.match(md, /Inline annotations are capped at 10 per step; 15 additional located issues/);

    const mdNoAnnotations = formatCheckSummary({
      ok: false,
      scope: "the whole project",
      parsed,
      exitCode: 1,
      annotations: false,
    });
    assert.match(mdNoAnnotations, /5 more issues omitted \(showing first 20 of 25\)/);
    assert.doesNotMatch(mdNoAnnotations, /Inline annotations are capped/);

    const rawLong = Array.from({ length: 75 }, (_, i) => `line ${i + 1}`).join("\n");
    const rawMd = formatCheckSummary({
      ok: false,
      scope: "the whole project",
      parsed: null,
      rawOutput: rawLong,
      exitCode: 1,
    });
    assert.match(rawMd, /15 more lines omitted \(showing first 60 of 75\)/);
  });
});
