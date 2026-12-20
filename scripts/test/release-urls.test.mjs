import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { extractReleaseReferences, fetchWithRetry, parseSums, verifyPublishedReleaseReferences } from "../release-urls.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");

const response = (status, body = "", headers = {}) =>
  new Response(body, { status, headers });

describe("release-urls extraction", () => {
  it("extracts release download URLs and Go submodule tags while ignoring non-semver placeholders", () => {
    const refs = extractReleaseReferences([
      {
        file: "docs/install.md",
        text: [
          "curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/callsign-install.mjs",
          "See https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/SHA256SUMS.",
          "Example placeholder: https://github.com/EvanGribar/Callsign/releases/download/vX.Y.Z/callsign-cli-X.Y.Z.tgz",
        ].join("\n"),
      },
      {
        file: "docs/languages.md",
        text: [
          "pip install https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/callsign_runtime-0.7.0-py3-none-any.whl",
          "go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v0.7.0",
        ].join("\n"),
      },
      {
        file: "skills/callsign-setup/SKILL.md",
        text: [
          "curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/callsign-install.mjs",
          "go get github.com/EvanGribar/Callsign/runtimes/go/callsign@vX.Y.Z",
        ].join("\n"),
      },
    ]);

    assert.deepEqual(
      refs.assets.map((a) => ({ asset: a.asset, tag: a.tag, files: a.files })),
      [
        { asset: "callsign-install.mjs", tag: "v0.7.0", files: ["docs/install.md", "skills/callsign-setup/SKILL.md"] },
        { asset: "SHA256SUMS", tag: "v0.7.0", files: ["docs/install.md"] },
        { asset: "callsign_runtime-0.7.0-py3-none-any.whl", tag: "v0.7.0", files: ["docs/languages.md"] },
      ],
    );
    assert.deepEqual(
      refs.goTags.map((g) => ({ gitTag: g.gitTag, files: g.files })),
      [{ gitTag: "runtimes/go/callsign/v0.7.0", files: ["docs/languages.md"] }],
    );
  });

  it("parses LF and CRLF SHA256SUMS manifests", () => {
    const sums = parseSums(`${"a".repeat(64)}  callsign-cli-0.7.0.tgz\r\n${"b".repeat(64)}  callsign-install.mjs\r\n`);
    assert.equal(sums.get("callsign-cli-0.7.0.tgz"), "a".repeat(64));
    assert.equal(sums.get("callsign-install.mjs"), "b".repeat(64));
  });
});

describe("release-urls published verification", () => {
  const sampleDocs = [
    {
      file: "docs/languages.md",
      text: [
        "curl -fsSLO https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/callsign-install.mjs",
        "pip install https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/callsign_runtime-0.7.0-py3-none-any.whl",
        "go get github.com/EvanGribar/Callsign/runtimes/go/callsign@v0.7.0",
      ].join("\n"),
    },
    {
      file: "docs/install.md",
      text: "https://github.com/EvanGribar/Callsign/releases/download/v0.7.0/SHA256SUMS",
    },
  ];

  it("passes when every documented asset is in SHA256SUMS and every Go tag exists", async () => {
    const refs = extractReleaseReferences(sampleDocs);
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, auth: init?.headers?.Authorization });
      if (url.endsWith("/v0.7.0/SHA256SUMS")) {
        return response(
          200,
          [
            `${"a".repeat(64)}  callsign-install.mjs`,
            `${"b".repeat(64)}  callsign_runtime-0.7.0-py3-none-any.whl`,
          ].join("\n"),
        );
      }
      if (url.endsWith("/git/ref/tags/runtimes/go/callsign/v0.7.0")) {
        return response(200, JSON.stringify({ ref: "refs/tags/runtimes/go/callsign/v0.7.0" }));
      }
      return response(404);
    };

    const result = await verifyPublishedReleaseReferences(refs, {
      fetchImpl,
      token: "test-token",
      sleep: async () => {},
    });
    assert.deepEqual(result.problems, []);
    assert.equal(result.checkedAssets, 3);
    assert.equal(result.checkedGoTags, 1);
    assert.equal(seen.length, 2, "SHA256SUMS should be fetched once per release");
    assert.equal(seen[1].auth, "Bearer test-token");
  });

  it("fails when a doc cites a release asset absent from SHA256SUMS or a missing Go submodule tag", async () => {
    const refs = extractReleaseReferences(sampleDocs);
    const fetchImpl = async (url) => {
      if (url.endsWith("/v0.7.0/SHA256SUMS")) {
        return response(200, `${"a".repeat(64)}  callsign-install.mjs\n`);
      }
      if (url.endsWith("/git/ref/tags/runtimes/go/callsign/v0.7.0")) {
        return response(404, JSON.stringify({ message: "Not Found" }));
      }
      return response(404);
    };

    const result = await verifyPublishedReleaseReferences(refs, {
      fetchImpl,
      token: "",
      sleep: async () => {},
    });
    assert.equal(result.problems.length, 2);
    assert.match(result.problems[0], /docs\/languages\.md:.*callsign_runtime-0\.7\.0-py3-none-any\.whl is absent from published v0\.7\.0 SHA256SUMS/);
    assert.match(result.problems[1], /docs\/languages\.md:.*runtimes\/go\/callsign\/v0\.7\.0 is not published.*HTTP 404/);
  });

  it("retries transient 5xx and rate-limit responses before succeeding, and does not retry 404", async () => {
    let calls = 0;
    const delays = [];
    const res = await fetchWithRetry(
      "https://example.test/SHA256SUMS",
      {},
      {
        maxAttempts: 4,
        baseDelayMs: 100,
        sleep: async (ms) => delays.push(ms),
        fetchImpl: async () => {
          calls++;
          if (calls === 1) return response(503);
          if (calls === 2) return response(429, "", { "retry-after": "2" });
          if (calls === 3) return response(403, "", { "x-ratelimit-remaining": "0" });
          return response(200, "ok");
        },
      },
    );
    assert.equal(res.status, 200);
    assert.equal(calls, 4);
    assert.deepEqual(delays, [100, 2000, 400]);

    let notFoundCalls = 0;
    const missing = await fetchWithRetry(
      "https://example.test/missing",
      {},
      {
        maxAttempts: 4,
        sleep: async () => {},
        fetchImpl: async () => {
          notFoundCalls++;
          return response(404);
        },
      },
    );
    assert.equal(missing.status, 404);
    assert.equal(notFoundCalls, 1);
  });

  it("keeps offline `node scripts/check-plugins.mjs` passing without network calls", () => {
    const r = spawnSync(process.execPath, ["scripts/check-plugins.mjs"], { cwd: repoRoot, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Plugins OK:/);
  });
});
