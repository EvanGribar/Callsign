import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { ensureBase, failureGuidance, findExisting, markerFor, upsertComment } from "../../action/lib.mjs";

const repo = resolve(import.meta.dirname, "../..");
const dirs = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "callsign-action-lib-"));
  dirs.push(d);
  return d;
};
const git = (cwd, ...args) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

describe("action.yml and run.mjs agree on the comment input", () => {
  it("hands the token to the script whatever spelling of `comment` is used", () => {
    const yml = readFileSync(join(repo, "action.yml"), "utf8");
    const line = /INPUT_GITHUB_TOKEN:\s*(.*)/.exec(yml)[1];
    assert.match(line, /inputs\.github-token/);
    assert.doesNotMatch(line, /inputs\.comment/, "the token must not depend on how `comment` is spelled");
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
    assert.equal(findExisting([{ id: 1, body: `${m}\nx`, user: { type: "User" } }, { id: 2, body: `${m}\ny`, user: { type: "Bot" } }], m)?.id, 2);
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
    const comments = Array.from({ length: 130 }, (_, i) => ({ id: i + 1, body: i === 120 ? `${marker}\nold` : "chatter", user: { type: "User" } }));
    const s = await server(comments);
    const r = await upsertComment({ api: s.api, number: 7, token: "t", marker, body: `${marker}\nnew` });
    s.close();
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(s.calls.filter((c) => c.method === "GET").map((c) => c.page), ["1", "2"]);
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
    assert.deepEqual(s.calls.filter((c) => c.method !== "GET").map((c) => c.method), ["POST"]);
  });

  it("posts its own comment when the matching one cannot be edited", async () => {
    const marker = markerFor(".");
    const s = await server([{ id: 5, body: `${marker}\nsomeone else`, user: { type: "User" } }], { patchStatus: 403 });
    const r = await upsertComment({ api: s.api, number: 7, token: "t", marker, body: `${marker}\nmine` });
    s.close();
    assert.equal(r.ok, true);
    assert.deepEqual(s.calls.filter((c) => c.method !== "GET").map((c) => c.method), ["PATCH", "POST"]);
  });

  it("gives up with a message, instead of hanging, when the API does not answer", async () => {
    const s = createServer(() => {});
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const r = await upsertComment({ api: `http://127.0.0.1:${s.address().port}/i`, number: 1, token: "t", marker: markerFor("."), body: "x", timeoutMs: 200 });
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
});

describe("failureGuidance", () => {
  it("suggests `callsign generate` only when the CLI says it fixes everything", () => {
    for (const cmd of [
      "callsign generate",
      "pnpm exec callsign generate",
      "npx --no -- callsign generate",
      "yarn callsign generate",
      "bun run callsign generate",
      "node .callsign/cli/callsign.js generate",
      "pnpm exec callsign check --fix",
    ]) {
      assert.match(failureGuidance(`Callsign check failed.\n\nRun \`${cmd}\` to fix all of these.`), /Run `callsign generate` to fix what it can/, cmd);
    }
    const manual = failureGuidance("Callsign check failed.\n  registry-code-removed\n  Fix: restore the code");
    assert.match(manual, /by hand/);
    assert.doesNotMatch(manual, /Run `callsign generate`/);
  });
});
