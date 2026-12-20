import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, before, describe, it } from "node:test";

const repo = resolve(import.meta.dirname, "../..");
const version = JSON.parse(readFileSync(join(repo, "packages/cli/package.json"), "utf8")).version;
const dirs = [];
const counts = new Map();
let tamperAfterFirst = false;

function tempDir(prefix) {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const sha512 = (b) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const sha1 = (b) => createHash("sha1").update(b).digest("hex");
const winShell = process.platform === "win32";

function run(cmd, argv, opts = {}) {
  return spawnSync(cmd, argv, { shell: winShell, encoding: "utf8", timeout: 180_000, ...opts });
}

describe("install-template pure helpers", () => {
  const text = readFileSync(join(repo, "scripts/install-template.mjs"), "utf8");
  const start = text.indexOf("// installer-pure-helpers:start");
  const end = text.indexOf("// installer-pure-helpers:end");
  assert.ok(start !== -1 && end > start, "pure helper markers present");
  const helpers = new Function(
    `${text.slice(start, end)}\nreturn { toPosix, localSpecForms, escapeJsonStringContent, yarnMajorFromVersion, isBerryYarnLockText, workspaceRootFlagFor, packageJsonSpec, npmLockSpecStrings, npmLockIntegrity, parsePnpmWorkspacePatterns, workspacePatternsFromPackageJson, globToRegExp, findYarnBerryChecksum, rewriteTextLockfile, detectManualRuntimeIds, manualRuntimeGuidance };`,
  )();

  it("detects the Yarn major version", () => {
    assert.equal(helpers.yarnMajorFromVersion("1.22.22"), 1);
    assert.equal(helpers.yarnMajorFromVersion("4.5.0"), 4);
    assert.equal(helpers.yarnMajorFromVersion("2.4.3\n"), 2);
    assert.equal(helpers.yarnMajorFromVersion(""), null);
    assert.equal(helpers.yarnMajorFromVersion(undefined), null);
  });

  it("recognises a Berry lockfile", () => {
    assert.equal(helpers.isBerryYarnLockText("__metadata:\n  version: 8\n"), true);
    assert.equal(helpers.isBerryYarnLockText("# yarn lockfile v1\n"), false);
  });

  it("gives a workspace-root flag only where the manager supports it", () => {
    const base = { berry: false, hasPnpmWorkspace: true, pkgWorkspaces: true };
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "pnpm" }), ["-w"]);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "pnpm", hasPnpmWorkspace: false }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "yarn" }), ["-W"]);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "yarn", berry: true }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "yarn", pkgWorkspaces: false }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "npm" }), []);
    assert.deepEqual(helpers.workspaceRootFlagFor({ ...base, pm: "bun" }), []);
  });

  it("lists local spec forms longest-first, so file: forms win over bare paths", () => {
    const forms = helpers.localSpecForms("C:\\tmp\\x\\callsign-cli-1.tgz", "../x/callsign-cli-1.tgz");
    assert.ok(forms.includes("file:C:/tmp/x/callsign-cli-1.tgz"));
    assert.ok(forms.includes("file:../x/callsign-cli-1.tgz"));
    assert.ok(forms.includes("../x/callsign-cli-1.tgz"));
    const lengths = forms.map((f) => f.length);
    assert.deepEqual(lengths, [...lengths].sort((a, b) => b - a));
  });

  it("rewrites a Berry lockfile descriptor and its workspace entry to the URL", () => {
    const url = "https://example.test/callsign-runtime-1.tgz";
    const lock = `"@callsign/runtime@file:C:/tmp/x.tgz::locator=t%40workspace%3A.":\n  resolution: "@callsign/runtime@file:/C%3A/tmp/x.tgz#/C%3A/tmp/x.tgz::hash=036820&locator=t%40workspace%3A."\n  checksum: 10c0/abc123\n\n"t@workspace:.":\n  dependencies:\n    "@callsign/runtime": "file:C:/tmp/x.tgz"\n`;
    const out = helpers.rewriteTextLockfile(lock, "yarn-berry", { name: "@callsign/runtime", url }, helpers.localSpecForms("C:\\tmp\\x.tgz", "../x.tgz"));
    assert.ok(out.includes(`"@callsign/runtime@${url}":`));
    assert.ok(out.includes(`resolution: "@callsign/runtime@${url}"`));
    assert.ok(out.includes(`"@callsign/runtime": "${url}"`));
    assert.ok(!out.includes("@file:"));
    assert.equal(helpers.findYarnBerryChecksum(out, `"@callsign/runtime@${url}"`), "10c0/abc123");
  });

  it("rewrites pnpm, Classic Yarn and Bun lockfile specs to the URL", () => {
    const url = "https://example.test/callsign-runtime-1.tgz";
    const forms = helpers.localSpecForms("C:\\tmp\\x.tgz", "../x.tgz");
    const pnpm = helpers.rewriteTextLockfile("specifier: file:C:/tmp/x.tgz\nversion: file:../x.tgz\ntarball: file:../x.tgz\n", "pnpm", { name: "@callsign/runtime", url }, forms);
    assert.ok(!pnpm.includes("file:") && pnpm.includes(`tarball: ${url}`));
    const classic = helpers.rewriteTextLockfile(`resolved "file:C:/tmp/x.tgz#${sha1(Buffer.from("x"))}"\n`, "yarn-classic", { name: "@callsign/runtime", url }, forms);
    assert.ok(classic.includes(`resolved "${url}#${sha1(Buffer.from("x"))}"`));
    const bun = helpers.rewriteTextLockfile('"@callsign/runtime": "C:/tmp/x.tgz",\n"@callsign/runtime@C:/tmp/x.tgz"\n', "bun", { name: "@callsign/runtime", url }, forms);
    assert.ok(!bun.includes("C:/tmp") && bun.includes(url));
  });

  it("collects npm lockfile specs and integrity (hoisted and nested)", () => {
    const lock = {
      packages: {
        "": { dependencies: { "@callsign/runtime": "file:../x.tgz" } },
        "node_modules/@callsign/runtime": { resolved: "file:../x.tgz", integrity: "sha512-AAA" },
      },
    };
    assert.deepEqual(helpers.npmLockSpecStrings(lock, "@callsign/runtime"), ["file:../x.tgz"]);
    assert.equal(helpers.npmLockIntegrity(lock, "@callsign/runtime"), "sha512-AAA");
    assert.equal(helpers.packageJsonSpec({ devDependencies: { "@callsign/cli": "file:../y.tgz" } }, "@callsign/cli"), "file:../y.tgz");

    const nestedLock = {
      packages: {
        "apps/web/node_modules/@callsign/runtime": { resolved: "file:../x.tgz", integrity: "sha512-BBB" },
      },
    };
    assert.equal(helpers.npmLockIntegrity(nestedLock, "@callsign/runtime"), "sha512-BBB");
  });

  it("parses pnpm-workspace.yaml, package.json workspaces, and globs", () => {
    assert.deepEqual(helpers.parsePnpmWorkspacePatterns("packages:\n  - 'apps/*'\n  - packages/* # comment\n  - '!packages/ignored'\n"), ["apps/*", "packages/*", "!packages/ignored"]);
    assert.deepEqual(helpers.parsePnpmWorkspacePatterns("packages: ['apps/*', 'libs/*']\n"), ["apps/*", "libs/*"]);
    assert.deepEqual(helpers.workspacePatternsFromPackageJson({ workspaces: ["apps/*", "packages/*"] }), ["apps/*", "packages/*"]);
    assert.deepEqual(helpers.workspacePatternsFromPackageJson({ workspaces: { packages: ["apps/*"] } }), ["apps/*"]);
    assert.equal(helpers.workspacePatternsFromPackageJson({ name: "plain" }), null);

    const re = helpers.globToRegExp("apps/*");
    assert.equal(re.test("apps/web"), true);
    assert.equal(re.test("apps/web/sub"), false);
    const deep = helpers.globToRegExp("packages/**");
    assert.equal(deep.test("packages/a/b"), true);
  });

  it("detects Java, Kotlin, C#, PHP, and Ruby manifests and formats runtime guidance", () => {
    assert.deepEqual(helpers.detectManualRuntimeIds(["pom.xml", "src/Main.java"]), ["java"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["build.gradle.kts", "src/Main.kt"]), ["kotlin"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["build.gradle.kts", "src/Main.java", "src/Extra.kt"]), ["java", "kotlin"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["App/App.csproj", "App/Program.cs"]), ["csharp"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["composer.json", "src/app.php"]), ["php"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["Gemfile", "lib/app.rb"]), ["ruby"]);
    assert.deepEqual(helpers.detectManualRuntimeIds(["package.json", "src/index.ts"]), []);

    const guidance = helpers.manualRuntimeGuidance(["java", "csharp", "php", "ruby"]).join("\n");
    assert.ok(guidance.includes("runtimes/jvm") && guidance.includes("mvn install"));
    assert.ok(guidance.includes("runtimes/dotnet") && guidance.includes("ProjectReference"));
    assert.ok(guidance.includes("runtimes/php") && guidance.includes("Composer `path` repository"));
    assert.ok(guidance.includes("runtimes/ruby") && guidance.includes("gem build"));
    assert.ok(guidance.includes("node .callsign/cli/callsign.js generate"));
  });
});

describe("install-template end to end (fake release, local server)", () => {
  const tarballs = {};
  let server;
  let base;
  let installer;

  function packFake(short, files) {
    const src = tempDir("callsign-fake-pkg-");
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(join(src, dirname(rel)), { recursive: true });
      writeFileSync(join(src, rel), content);
    }
    writeFileSync(
      join(src, "package.json"),
      JSON.stringify({ name: `@callsign/${short}`, version, type: "module", main: "index.js" }),
    );
    const dest = tempDir("callsign-fake-out-");
    const r = run("npm", ["pack", src, "--silent", "--pack-destination", dest]);
    assert.equal(r.status, 0, `npm pack failed: ${r.stderr}`);
    const file = `callsign-${short}-${version}.tgz`;
    return readFileSync(join(dest, file));
  }

  before(() => {
    tarballs.runtime = packFake("runtime", { "index.js": "export const x = 1;\n" });
    tarballs.cli = packFake("cli", {
      "index.js": "export const y = 2;\n",
      "dist/bin.js": "#!/usr/bin/env node\nconsole.log('fake callsign argv=' + JSON.stringify(process.argv.slice(2)));\n",
    });
    server = createServer((req, res) => {
      const file = decodeURIComponent(new URL(req.url, "http://x").pathname).split("/").pop();
      const n = (counts.get(file) ?? 0) + 1;
      counts.set(file, n);
      const good = Object.values(tarballs).find((b, i) => (i === 0 ? file.includes("runtime") : file.includes("cli")));
      if (!good) return res.writeHead(404).end();
      const body = tamperAfterFirst && n > 1 ? Buffer.alloc(10, 88) : good;
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": body.length });
      res.end(body);
    });
    return new Promise((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
  });

  after(() => {
    server?.close();
    dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
  });

  function renderInstaller() {
    const port = server.address().port;
    base = `http://127.0.0.1:${port}`;
    const template = readFileSync(join(repo, "scripts/install-template.mjs"), "utf8");
    const rendered = template
      .replaceAll("__VERSION__", version)
      .replaceAll("__BASE__", base)
      .replaceAll("__RUNTIME_SHA__", sha256(tarballs.runtime))
      .replaceAll("__CLI_SHA__", sha256(tarballs.cli))
      .replaceAll("__PYTHON_WHEEL__", `callsign_runtime-${version}-py3-none-any.whl`)
      .replaceAll("__PYTHON_WHEEL_SHA__", "0".repeat(64));
    installer = join(tempDir("callsign-installer-"), "callsign-install.mjs");
    writeFileSync(installer, rendered);
    return {
      runtime: `${base}/callsign-runtime-${version}.tgz`,
      cli: `${base}/callsign-cli-${version}.tgz`,
    };
  }

  // Async on purpose: the server lives in this process, so a synchronous spawn would block it.
  function spawnAsync(cmd, argv, opts) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(cmd, argv, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => child.kill(), 180_000);
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        resolvePromise({ status: code, stdout, stderr });
      });
    });
  }

  async function runInstaller(pm) {
    const urls = renderInstaller();
    counts.clear();
    tamperAfterFirst = true; // any second fetch of a tarball gets garbage
    const project = tempDir("callsign-project-");
    const pkg = { name: "t", version: "1.0.0", private: true };
    if (pm === "pnpm") writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(project, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    // A spaced TMPDIR puts the installer's downloaded tarballs under a path with spaces,
    // which the Windows shell spawn must survive.
    const spacedTmp = tempDir("callsign spaced tmp-");
    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...process.env, TEMP: spacedTmp, TMP: spacedTmp, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    tamperAfterFirst = false;
    assert.equal(r.status, 0, `installer failed (${pm}):\n${r.stdout}\n${r.stderr}`);
    // The verified copies were installed: each tarball was downloaded exactly once.
    assert.equal(counts.get(`callsign-runtime-${version}.tgz`), 1, "runtime fetched more than once");
    assert.equal(counts.get(`callsign-cli-${version}.tgz`), 1, "cli fetched more than once");
    const written = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    assert.equal(written.dependencies["@callsign/runtime"], urls.runtime);
    assert.equal(written.devDependencies["@callsign/cli"], urls.cli);
    const installed = JSON.parse(readFileSync(join(project, "node_modules/@callsign/runtime/package.json"), "utf8"));
    assert.equal(installed.version, version);
    return { project, urls };
  }

  it("npm: installs the verified tarballs and pins the URLs with their integrity", async () => {
    const { project, urls } = await runInstaller("npm");
    const lock = JSON.parse(readFileSync(join(project, "package-lock.json"), "utf8"));
    for (const [name, key] of [["@callsign/runtime", "runtime"], ["@callsign/cli", "cli"]]) {
      const entry = lock.packages[`node_modules/${name}`];
      assert.equal(entry.resolved, urls[key], `${name} resolved`);
      assert.equal(entry.integrity, sha512(tarballs[key]), `${name} integrity`);
    }
  });

  it("pnpm: installs the verified tarballs and pins the URLs with their integrity", async (t) => {
    const check = run("pnpm", ["--version"]);
    if (check.status !== 0) return t.skip("pnpm not available");
    const { project, urls } = await runInstaller("pnpm");
    const lock = readFileSync(join(project, "pnpm-lock.yaml"), "utf8");
    for (const key of ["runtime", "cli"]) {
      assert.ok(lock.includes(`tarball: ${urls[key]}`), `pnpm-lock tarball for ${key}`);
      assert.ok(lock.includes(`integrity: ${sha512(tarballs[key])}`), `pnpm-lock integrity for ${key}`);
    }
    assert.ok(!/(?<![\w])file:/.test(lock), `pnpm-lock has no file: spec left, got:\n${lock.split("\n").filter((l) => /(?<![\w])file:/.test(l)).join("\n")}`);
  });

  function makeWorkspace(pm) {
    const project = tempDir("callsign-ws-");
    const rootPkg = { name: "ws-root", version: "1.0.0", private: true };
    if (pm === "pnpm") {
      writeFileSync(join(project, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
      writeFileSync(join(project, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    } else {
      rootPkg.workspaces = ["apps/*"];
    }
    writeFileSync(join(project, "package.json"), JSON.stringify(rootPkg, null, 2) + "\n");
    for (const name of ["api", "web"]) {
      mkdirSync(join(project, "apps", name), { recursive: true });
      writeFileSync(join(project, "apps", name, "package.json"), JSON.stringify({ name: `@acme/${name}`, version: "1.0.0", private: true }, null, 2) + "\n");
    }
    return project;
  }

  it("npm workspace root: installs only @callsign/cli at root, prints per-package commands, and exits 0", async () => {
    const urls = renderInstaller();
    counts.clear();
    const project = makeWorkspace("npm");
    const r = await spawnAsync(process.execPath, [installer], {
      cwd: project,
      env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    assert.equal(r.status, 0, `installer failed:\n${r.stdout}\n${r.stderr}`);
    assert.equal(counts.get(`callsign-cli-${version}.tgz`), 1, "cli fetched once");
    assert.equal(counts.get(`callsign-runtime-${version}.tgz`) ?? 0, 0, "runtime not fetched at workspace root");
    const written = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    assert.equal(written.devDependencies["@callsign/cli"], urls.cli);
    assert.equal(written.dependencies?.["@callsign/runtime"], undefined);
    assert.ok(r.stdout.includes("--package apps/api"), `expected apps/api command:\n${r.stdout}`);
    assert.ok(r.stdout.includes("--package apps/web"), `expected apps/web command:\n${r.stdout}`);
    assert.ok(!r.stdout.includes("fake callsign argv="), "must not run root setup");
  });

  it("npm workspace root with --single-project: installs both packages at root and runs setup --single-project", async () => {
    const urls = renderInstaller();
    counts.clear();
    const project = makeWorkspace("npm");
    const r = await spawnAsync(process.execPath, [installer, "--single-project"], {
      cwd: project,
      env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    assert.equal(r.status, 0, `installer failed:\n${r.stdout}\n${r.stderr}`);
    const written = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    assert.equal(written.dependencies["@callsign/runtime"], urls.runtime);
    assert.equal(written.devDependencies["@callsign/cli"], urls.cli);
    assert.ok(r.stdout.includes('fake callsign argv=["setup","--single-project"]'), `expected setup --single-project:\n${r.stdout}`);
  });

  it("npm workspace root with --package apps/web: installs cli at root, runtime in apps/web, and runs --cwd apps/web setup", async () => {
    const urls = renderInstaller();
    counts.clear();
    const project = makeWorkspace("npm");
    const r = await spawnAsync(process.execPath, [installer, "--package", "apps/web"], {
      cwd: project,
      env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    assert.equal(r.status, 0, `installer failed:\n${r.stdout}\n${r.stderr}`);
    const rootPkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    const webPkg = JSON.parse(readFileSync(join(project, "apps/web/package.json"), "utf8"));
    assert.equal(rootPkg.devDependencies["@callsign/cli"], urls.cli);
    assert.equal(rootPkg.dependencies?.["@callsign/runtime"], undefined);
    assert.equal(webPkg.dependencies["@callsign/runtime"], urls.runtime);
    assert.ok(r.stdout.includes('fake callsign argv=["--cwd","apps/web","setup"]'), `expected --cwd apps/web setup:\n${r.stdout}`);
  });

  it("pnpm workspace root: default installs only cli at root, --package installs runtime into member package", async (t) => {
    const check = run("pnpm", ["--version"]);
    if (check.status !== 0) return t.skip("pnpm not available");
    const urls = renderInstaller();
    const project = makeWorkspace("pnpm");
    const r1 = await spawnAsync(process.execPath, [installer], { cwd: project, env: process.env });
    assert.equal(r1.status, 0, `pnpm root install failed:\n${r1.stdout}\n${r1.stderr}`);
    const rootPkg = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
    assert.equal(rootPkg.devDependencies["@callsign/cli"], urls.cli);
    assert.equal(rootPkg.dependencies?.["@callsign/runtime"], undefined);
    assert.ok(r1.stdout.includes("--package apps/api"));
    assert.ok(r1.stdout.includes("--package apps/web"));

    const r2 = await spawnAsync(process.execPath, [installer, "--package", "apps/web"], { cwd: project, env: process.env });
    assert.equal(r2.status, 0, `pnpm --package failed:\n${r2.stdout}\n${r2.stderr}`);
    const webPkg = JSON.parse(readFileSync(join(project, "apps/web/package.json"), "utf8"));
    assert.equal(webPkg.dependencies["@callsign/runtime"], urls.runtime);
    const lock = readFileSync(join(project, "pnpm-lock.yaml"), "utf8");
    assert.ok(lock.includes(`tarball: ${urls.runtime}`), "pnpm-lock runtime tarball");
    assert.ok(lock.includes(`tarball: ${urls.cli}`), "pnpm-lock cli tarball");
    assert.ok(!/(?<![\w])file:/.test(lock), "pnpm-lock has no file: spec left");
    assert.ok(r2.stdout.includes('fake callsign argv=["--cwd","apps/web","setup"]'));
  });

  it("non-JS (Java): installs @callsign/cli into .callsign/cli/ and prints manual runtime guidance", async () => {
    renderInstaller();
    counts.clear();
    const project = tempDir("callsign-java-project-");
    writeFileSync(join(project, "pom.xml"), "<project></project>\n");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src/Main.java"), 'public class Main { void f() { throw new RuntimeException("x"); } }\n');
    const r = await spawnAsync(process.execPath, [installer, "--no-setup"], {
      cwd: project,
      env: { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_update_notifier: "false" },
    });
    assert.equal(r.status, 0, `installer failed:\n${r.stdout}\n${r.stderr}`);
    assert.ok(r.stdout.includes("Installed @callsign/cli into .callsign/cli/"));
    assert.ok(r.stdout.includes("Java runtime:") && r.stdout.includes("runtimes/jvm"));
    assert.ok(r.stdout.includes("node .callsign/cli/callsign.js generate"));
  });
});
